"""Native OpenCode undo/redo with a read-only, exact file-impact preview."""
from __future__ import annotations

import asyncio
import hashlib
import os
from pathlib import Path
import re
import stat
import subprocess
from uuid import uuid4

from .claude_file_checkpoints import file_versions


class SnapshotPlan:
    def __init__(self, workspace, state_root, project_id):
        if not isinstance(project_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", project_id):
            raise ValueError("原生快照工程身份不可核验")
        self.root = Path(workspace).resolve()
        parent = Path(state_root) / "data/opencode/snapshot" / project_id
        repos = [p for p in parent.iterdir() if p.is_dir() and (p / "HEAD").is_file()] if parent.is_dir() else []
        if len(repos) != 1:
            raise ValueError("此会话尚无唯一原生文件快照；旧轮次不会补录")
        self.repo = repos[0]

    def git(self, *args):
        result = subprocess.run(["git", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "--literal-pathspecs",
            "--git-dir", str(self.repo), "--work-tree", str(self.root), *args], cwd=self.root,
            env={k: v for k, v in os.environ.items() if not k.startswith("GIT_")}, capture_output=True, timeout=5)
        if result.returncode or len(result.stdout) > 8 * 1024 * 1024:
            raise ValueError("原生快照暂不可完整读取，请在原 CLI 核验")
        return result.stdout

    def entries(self, ref):
        if not isinstance(ref, str) or not re.fullmatch(r"[a-f0-9]{40,64}", ref):
            raise ValueError("原生文件快照位置不可核验")
        rows = {}
        for record in self.git("ls-tree", "-rz", ref).split(b"\0"):
            if not record: continue
            meta, name = record.split(b"\t", 1)
            mode, kind, _ = meta.decode().split()
            rows[name.decode("utf-8")] = (mode, kind)
        return rows

    def validate_paths(self, files):
        for name in files:
            path = self.root / name
            if (not name or Path(name).is_absolute() or ".." in Path(name).parts
                    or not path.resolve().is_relative_to(self.root)):
                raise ValueError("原生快照包含工程外文件")

    def modes(self, files):
        return {name: bool((self.root / name).stat().st_mode & stat.S_IXUSR)
                if (self.root / name).exists() else None for name in files}

    def build(self, session, messages, first_id):
        revert = session.get("revert")
        targets = {}
        if revert:
            if revert.get("messageID") != first_id or revert.get("partID"):
                raise ValueError("原生会话已有其他撤销位置，请在原 CLI 核验")
            ref = revert.get("snapshot")
            entries = self.entries(ref)
            self.validate_paths(entries)
            if any(mode not in {"100644", "100755"} or kind != "blob" for mode, kind in entries.values()):
                raise ValueError("原生快照包含链接或特殊文件，请在原 CLI 核验")
            # unrevert uses checkout-index -a: it writes every saved entry,
            # not only the files named by this turn's patch parts.
            changed = self.git("diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", ref, "--").split(b"\0")
            targets = {name.decode("utf-8"): (ref, entries[name.decode("utf-8")]) for name in changed
                       if name and name.decode("utf-8") in entries}
        else:
            start = next((i for i, row in enumerate(messages) if row["info"]["id"] == first_id), None)
            if start is None: raise ValueError("原生撤销起点已不存在")
            rows = messages[start:]
            if not any(p.get("type") == "step-start" and p.get("snapshot") for row in rows for p in row.get("parts", [])):
                raise ValueError("此轮没有原生文件快照，不能仅撤消息冒充文件撤销")
            for row in rows:
                for part in row.get("parts", []):
                    if part.get("type") != "patch": continue
                    entries = self.entries(part.get("hash"))
                    for path in part.get("files", []):
                        name = str(Path(path).relative_to(self.root))
                        targets.setdefault(name, (part["hash"], entries.get(name)))
        files = sorted(targets)
        if len(files) > 200: raise ValueError("影响超过200个文件，请在原 CLI 核验")
        self.validate_paths(files)
        before = file_versions(self.root, files)
        expected, expected_modes, total = {}, {}, 0
        for name, (ref, entry) in targets.items():
            if entry is None:
                expected[name] = None
                expected_modes[name] = None
            elif entry[0] not in {"100644", "100755"} or entry[1] != "blob":
                raise ValueError("原生快照包含链接或特殊文件，请在原 CLI 核验")
            else:
                content = self.git("cat-file", "blob", ref + ":" + name)
                total += len(content)
                if total > 8 * 1024 * 1024: raise ValueError("原生快照内容过大，请在原 CLI 核验")
                expected[name] = hashlib.sha256(content).hexdigest()
                expected_modes[name] = entry[0] == "100755"
        return {"action": "redo" if revert else "undo", "files": files, "before": before, "expected": expected,
                "revert": revert, "modes": self.modes(files), "expectedModes": expected_modes}


class OpenCodeRevert:
    def __init__(self, adapter):
        self.adapter, self.previews = adapter, {}

    async def read(self, task_id, request, thread_id, message_ids, *, token=None, action=None):
        adapter = self.adapter
        root = Path(await adapter._workspace_for(request.module_id)).resolve()
        key = (request.user_id, adapter.id, request.module_id, request.input.get("conversationId"))
        saved = await asyncio.to_thread(adapter.native_store.read_owned, key, task_id)
        if (request.capability != "module.edit" or root not in adapter.editable_workspaces or not saved
                or saved["thread_id"] != thread_id or not message_ids or saved["turn_id"] != message_ids[-1]):
            raise ValueError("原生撤销不属于本卡最新编辑轮次")
        preview = self.previews.get(key)
        if token and (not preview or preview["token"] != token or preview["identity"] != (task_id, thread_id, message_ids)
                      or preview["plan"]["action"] != action):
            raise ValueError("撤销预览已失效，请重新核对，尚未执行")
        await asyncio.to_thread(adapter.native_store.claim, key, root, task_id, expected_owner=task_id)
        connection = None
        sent = completed = released = False
        try:
            binary = adapter._executable()
            if not binary: raise ValueError("未找到本机 OpenCode")
            connection = adapter.connection(binary, root, key, editable=True)
            await connection.start()
            if not connection.file_snapshots: raise ValueError("仅支持已授权的 Git 根目录工程")
            session = await connection.request("GET", f"/session/{thread_id}")
            if session.get("id") != thread_id or Path(session.get("directory", "")).resolve() != root:
                raise ValueError("原生会话与工程不一致")
            messages = await connection.request("GET", f"/session/{thread_id}/message")
            users = [row["info"]["id"] for row in messages if row["info"].get("role") == "user"]
            if message_ids[0] not in users or users[users.index(message_ids[0]):] != message_ids:
                raise ValueError("原生会话已有其他轮次，不能撤销旧位置")
            planner = SnapshotPlan(root, adapter._state_root(key), session.get("projectID"))
            plan = await asyncio.to_thread(planner.build, session, messages, message_ids[0])
            if token:
                if plan != preview["plan"]: raise ValueError("预览后文件或原生状态已变化，请重新预览，尚未执行")
                self.previews.pop(key, None)
                sent = True
                result = await connection.request("POST", f"/session/{thread_id}/" + ("revert" if action == "undo" else "unrevert"),
                    {"messageID": message_ids[0]} if action == "undo" else {})
                if ((action == "undo" and (result.get("revert") or {}).get("messageID") != message_ids[0])
                        or (action == "redo" and result.get("revert"))
                        or await asyncio.to_thread(file_versions, root, plan["files"]) != plan["expected"]
                        or await asyncio.to_thread(planner.modes, plan["files"]) != plan["expectedModes"]):
                    raise RuntimeError("原生撤销结果未完整确认")
                completed = True
                return {"action": action, "files": plan["files"]}
            value = {"token": str(uuid4()), "identity": (task_id, thread_id, message_ids), "plan": plan}
            self.previews[key] = value
            return {"action": plan["action"], "files": plan["files"], "previewToken": value["token"]}
        except BaseException:
            if sent: raise RuntimeError("原生撤销结果待核验；不会自动重试，请在原 CLI 核验") from None
            raise
        finally:
            try:
                if connection: await connection.close()
                released = True
            except BaseException:
                self.previews.pop(key, None)
                raise RuntimeError("原生撤销连接释放未确认，请核验后再继续") from None
            finally:
                await asyncio.to_thread(adapter.native_store.update, key, task_id,
                    state="idle" if released and (not sent or completed) else "unconfirmed")
