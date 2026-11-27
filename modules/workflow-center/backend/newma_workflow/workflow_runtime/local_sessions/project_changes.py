"""Workspace changes and explicitly confirmed index edits, never Agent attribution."""
from __future__ import annotations

import os
import re
from datetime import datetime, timezone
from pathlib import Path
import subprocess

from .project_files import ProjectFiles, ProjectFileConflict, ProjectFileUnconfirmed

MAX_FILES = 200
MAX_DIFF_BYTES = 500_000


class ProjectChanges:
    def __init__(self, files: ProjectFiles):
        self.files = files

    @staticmethod
    def _git(root, args, config=(), *, allowed=(0,), input_data=None, index_file=None, operation="暂存区操作"):
        env = {key: value for key, value in os.environ.items() if key not in {
            "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_EXTERNAL_DIFF"}}
        env["GIT_OPTIONAL_LOCKS"] = "0"
        if index_file is not None:
            env["GIT_INDEX_FILE"] = str(index_file)
        command = ["git", "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false",
                   "-c", "core.untrackedCache=false", "-c", "core.pager=cat", *config, *args]
        try:
            result = subprocess.run(command, cwd=root, env=env, input=input_data, capture_output=True, timeout=8)
        except (OSError, subprocess.TimeoutExpired):
            if input_data is not None:
                raise ProjectFileUnconfirmed(f"{operation}结果未确认，请刷新Git改动核验；不会自动重发") from None
            raise ValueError("工作区改动暂不可读，请确认Git可用后刷新") from None
        if result.returncode not in allowed:
            if input_data is not None:
                if operation == "Git提交":
                    raise ProjectFileUnconfirmed("Git提交结果未确认，请核验提交历史；不会自动重发")
                raise ProjectFileConflict(f"{operation}未完成，暂存区已变化或被其他Git操作占用；请刷新后重新确认")
            raise ValueError("无法读取Git工作区；请选择有效工程目录")
        return result.stdout

    def _scope(self, target_id):
        root = self.files._root(target_id)
        prefix = self._git(root, ["rev-parse", "--show-prefix"]).decode().strip()
        # Even `git status` can invoke clean/process filters. Disable configured filters
        # for this read, rather than executing project programs while opening a card.
        names = self._git(root, ["config", "--name-only", "--get-regexp", r"^filter\..*\.(clean|smudge|process|required)$"], allowed=(0, 1))
        config = []
        for name in names.decode().splitlines():
            config += ["-c", name + ("=false" if name.endswith(".required") else "=")]
        return root, prefix, config

    def _entries(self, root, prefix, config):
        data = self._git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all", "--", "."], config)
        if len(data) > 4_000_000:
            raise ValueError("工作区改动过多，请缩小所选工程范围")
        parts = iter(data.split(b"\0"))
        entries = []
        for raw in parts:
            if not raw:
                continue
            status, full_path = raw[:2].decode(), os.fsdecode(raw[3:])
            original = os.fsdecode(next(parts, b"")) if "R" in status or "C" in status else ""
            if not full_path.startswith(prefix):
                continue
            name = full_path[len(prefix):]
            if not self.files._visible(name):
                continue
            path = root / name
            if path.is_symlink() or not path.resolve().is_relative_to(root):
                continue
            old = original[len(prefix):] if original.startswith(prefix) else ""
            if old and not self.files._visible(old):
                old = ""
            entries.append({"path": name, "originalPath": old or None, "status": status,
                            "staged": status[0] not in " ?", "unstaged": status[1] not in " ?",
                            "untracked": status == "??", "conflict": "U" in status or status in {"AA", "DD"}})
        return entries

    def list(self, target_id, query="", status="all", offset=0):
        if len(query) > 200 or status not in {"all", "staged", "unstaged", "untracked", "conflict"} or not 0 <= offset <= 1_000_000:
            raise ValueError("请使用有效的改动筛选条件（搜索词不超过200字）")
        root, prefix, config = self._scope(target_id)
        entries = self._entries(root, prefix, config)
        needle = query.strip().casefold()
        entries = [entry for entry in entries if (status == "all" or entry[status])
                   and (not needle or needle in entry["path"].casefold() or needle in (entry["originalPath"] or "").casefold())]
        entries.sort(key=lambda entry: (entry["path"].casefold(), entry["path"]))
        total = len(entries)
        # If files disappear while browsing, return the last existing page.
        offset = min(offset, max(0, (total - 1) // MAX_FILES * MAX_FILES))
        return {"targetId": target_id, "files": entries[offset:offset + MAX_FILES], "hasMore": offset + MAX_FILES < total,
                "total": total, "offset": offset, "limit": MAX_FILES,
                "asOf": datetime.now(timezone.utc).isoformat(), "attribution": "workspace-not-run"}

    def diff(self, target_id, name, stage):
        if stage not in {"staged", "unstaged"} or not self.files._visible(name):
            raise ValueError("请选择工程内可读的文本/代码改动")
        root, prefix, config = self._scope(target_id)
        entry = next((item for item in self._entries(root, prefix, config) if item["path"] == name), None)
        if not entry or not (entry[stage] or stage == "unstaged" and entry["untracked"]):
            raise ValueError("文件改动状态已变化，请刷新列表")
        if entry["untracked"]:
            path = root / name
            if path.stat().st_size > 2 * 1024 * 1024:
                raise ValueError("文本改动超过2MB，请在原编辑器中查看")
            with path.open("rb") as file:
                data = file.read(2 * 1024 * 1024 + 1)
            if len(data) > 2 * 1024 * 1024:
                raise ValueError("文本改动超过2MB，请在原编辑器中查看")
            # Git quotes unusual filenames and preserves executable mode/BOM.
            patch = self._git(root, ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color",
                                     "--", "/dev/null", name], config, allowed=(0, 1))
        else:
            paths = [name]
            if entry["originalPath"]:
                old = root / entry["originalPath"]
                if not old.is_symlink() and old.resolve().is_relative_to(root):
                    paths.append(entry["originalPath"])
            patch = self._git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--relative", "--find-renames",
                                     "--unified=3", *( ["--cached"] if stage == "staged" else [] ), "--", *paths], config)
        index_note = ""
        try:
            patch.decode("utf-8")
        except UnicodeError:
            index_note = "非UTF-8差异请使用原Git客户端暂存"
        if entry["untracked"] and b"\r" in data:
            index_note = "特殊换行的新文件请使用原Git客户端暂存"
        if re.search(rb"^(?:old mode|new mode|deleted file mode|new file mode) (?:120000|160000)$", patch, re.M):
            index_note = "符号链接和子模块请使用原Git客户端管理"
        if ("R" in entry["status"] or "C" in entry["status"]) and not entry["originalPath"]:
            index_note = "重命名来源不在可编辑工程范围"
        truncated = len(patch) > MAX_DIFF_BYTES
        if truncated:
            patch = patch[:MAX_DIFF_BYTES].rsplit(b"\n", 1)[0] + b"\n"
        if truncated or b"Binary files " in patch or entry["conflict"] or not patch:
            index_note = "仅可操作完整、无冲突的文本差异"
        editable = self.files.targets.get(target_id, {}).get("editable")
        return {"targetId": target_id, "path": name, "stage": stage, "diff": patch.decode("utf-8", errors="replace"),
                "truncated": truncated, "binary": b"Binary files " in patch, "conflict": entry["conflict"],
                "indexAction": ("unstage" if stage == "staged" else "stage") if editable and not index_note else None,
                "indexNote": index_note,
                "asOf": datetime.now(timezone.utc).isoformat(), "attribution": "workspace-not-run"}

    def apply_index(self, target_id, name, action, expected_diff):
        if not self.files.targets.get(target_id, {}).get("editable"):
            raise PermissionError("此工程未开放编辑")
        if action not in {"stage", "unstage"}:
            raise ValueError("仅支持暂存或取消暂存")
        stage = "staged" if action == "unstage" else "unstaged"
        current = self.diff(target_id, name, stage)
        if current["indexAction"] != action:
            raise ValueError(current["indexNote"] or "此差异不可操作")
        if current["diff"] != expected_diff:
            raise ProjectFileConflict("文件差异已变化，请重新查看并确认")
        root, prefix, config = self._scope(target_id)
        entry = next((item for item in self._entries(root, prefix, config) if item["path"] == name), None)
        if not entry:
            raise ProjectFileConflict("文件改动状态已变化，请刷新列表")
        paths = [name, *([entry["originalPath"]] if entry["originalPath"] else [])]
        for path in paths:
            candidate = root
            for part in Path(path).parts:
                candidate /= part
                if candidate.is_symlink():
                    raise ValueError("符号链接路径不可操作暂存区")
        attrs = self._git(root, ["check-attr", "-z", "filter", "working-tree-encoding", "--", *paths], config).split(b"\0")
        if any(value not in {b"unspecified", b"unset"} for value in attrs[2::3]):
            raise ValueError("文件使用Git过滤器或特殊编码，请在原Git客户端暂存")
        repo = Path(os.fsdecode(self._git(root, ["rev-parse", "--show-toplevel"])).strip())
        # Apply the verified server patch under Git's index lock. Never run add,
        # reset, checkout, hooks, or modify the working file. Concurrent file edits
        # remain unstaged; concurrent incompatible index edits make apply fail.
        self._git(repo, ["apply", "--cached", "--whitespace=nowarn", *(["--reverse"] if action == "unstage" else []),
                         *(["--directory=" + prefix.rstrip("/")] if prefix else []), "-"],
                  [*config, "-c", "core.hooksPath=/dev/null"], input_data=current["diff"].encode("utf-8"))
        return {"targetId": target_id, "path": name, "action": action, "status": "applied"}
