"""Owned Claude file rewind: native preview, explicit restore, no model input."""
from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path
from uuid import UUID, uuid4


def file_versions(root, files):
    versions, total = {}, 0
    for name in files:
        path = root / name
        if any(p.is_symlink() for p in (path, *path.parents) if p.is_relative_to(root)):
            raise ValueError("检查点含链接文件，请在原 CLI 核验")
        if not path.exists():
            versions[name] = None
            continue
        if not path.is_file():
            raise ValueError("检查点含特殊文件，请在原 CLI 核验")
        size = path.stat().st_size
        total += size
        if size > 2 * 1024 * 1024 or total > 8 * 1024 * 1024:
            raise ValueError("检查点文件过大，请在原 CLI 恢复")
        versions[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return versions


class ClaudeFileCheckpoints:
    def __init__(self, adapter):
        self.adapter = adapter
        self.previews = {}

    async def read(self, task_id, request, thread_id, message_id, restore_token=None):
        adapter = self.adapter
        if request.profile != "edit" and request.capability != "module.edit":
            raise ValueError("此轮未启用文件检查点，请从新的工程编辑轮次开始")
        UUID(message_id)
        key = (request.user_id, adapter.id, request.module_id, request.input.get("conversationId"))
        root = Path(await adapter._workspace_for(request.module_id)).resolve()
        if root not in adapter.editable_workspaces:
            raise ValueError("此工程当前未开放编辑检查点")
        saved = await asyncio.to_thread(adapter.native_store.read_owned, key, task_id)
        if not saved or saved["thread_id"] != thread_id:
            raise ValueError("检查点不属于本卡最新原生轮次")
        preview = self.previews.get(key)
        if restore_token and (not preview or preview["token"] != restore_token
                or preview["identity"] != (task_id, thread_id, message_id)):
            raise ValueError("预览已失效，请重新读取并确认，未恢复文件")
        binary = adapter._executable()
        if not binary:
            raise ValueError("未找到本机 Claude Code CLI")
        await asyncio.to_thread(adapter.native_store.claim, key, root, task_id, expected_owner=task_id)
        connection, mutation_sent, restored = None, False, False
        try:
            connection = adapter.connection_factory(binary, root, thread_id, resume=True, file_checkpointing=True)
            await connection.start()
            result = await connection.request("rewind_files", {"user_message_id": message_id, "dry_run": True})
            if not result.get("canRewind"):
                raise ValueError("原生文件检查点不可用；旧轮次可能未启用检查点或记录已清理")
            files = result.get("filesChanged")
            if not isinstance(files, list) or len(files) > 200 or any(not isinstance(p, str) for p in files):
                raise ValueError("原生检查点未返回可完整处理的文件清单，请在原 CLI 核验")
            try:
                relative = sorted({str(Path(p).absolute().relative_to(root)) for p in files})
                if any(not (root / p).resolve().is_relative_to(root) or ".." in Path(p).parts for p in relative):
                    raise ValueError()
            except (ValueError, OSError):
                raise ValueError("检查点包含当前工程外的文件，请在原 CLI 核验") from None
            if restore_token:
                if relative != preview["files"] or await asyncio.to_thread(file_versions, root, relative) != preview["versions"]:
                    raise ValueError("文件在预览后已变化，请重新读取并确认，未恢复文件")
                self.previews.pop(key, None)  # A write is never replayed using the same preview.
                mutation_sent = True
                result = await connection.request("rewind_files", {"user_message_id": message_id, "dry_run": False})
                if not result.get("canRewind") or result.get("skippedLinks"):
                    raise RuntimeError("原生文件回退未完整确认，请在原 CLI 核验")
                checked = await connection.request("rewind_files", {"user_message_id": message_id, "dry_run": True})
                if not checked.get("canRewind") or checked.get("filesChanged") != []:
                    raise RuntimeError("文件回退后仍有差异，结果待核验；不会自动重试")
                restored = True
                return {"files": relative}
            value = {"files": relative, **{field: result[field] for field in ("insertions", "deletions")
                if type(result.get(field)) is int and result[field] >= 0}}
            self.previews.pop(key, None)
            if relative:
                try:
                    versions = await asyncio.to_thread(file_versions, root, relative)
                except (ValueError, OSError):
                    return {**value, "restoreNote": "此检查点仅可预览，请在原 CLI 恢复"}
                token = str(uuid4())
                self.previews[key] = {"token": token, "identity": (task_id, thread_id, message_id),
                                      "files": relative, "versions": versions}
                value["restoreToken"] = token
            return value
        except Exception:
            if mutation_sent:
                raise RuntimeError("文件回退结果待核验；不会自动重试，请在原 CLI 核验") from None
            raise
        finally:
            released = connection is None
            try:
                if connection:
                    await connection.close()
                released = True
            except BaseException:
                self.previews.pop(key, None)
                restored = False
                if mutation_sent:
                    raise RuntimeError("文件回退后连接释放未确认，请读取回执并在原 CLI 核验") from None
                raise RuntimeError("检查点预览连接释放未确认，请在原 CLI 核验；暂不能继续此线程") from None
            finally:
                await asyncio.to_thread(adapter.native_store.update, key, task_id,
                    state="unconfirmed" if not released or mutation_sent and not restored else "idle")
