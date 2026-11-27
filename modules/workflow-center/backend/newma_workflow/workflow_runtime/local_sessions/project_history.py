"""Read-only, project-scoped Git history. Never checks out or modifies the index."""
from __future__ import annotations

from datetime import datetime, timezone
import os
import re

from .project_changes import ProjectChanges, MAX_DIFF_BYTES, MAX_FILES

PAGE_SIZE = 25


class ProjectHistory:
    def __init__(self, changes: ProjectChanges):
        self.changes = changes

    def branches(self, target_id):
        root, _, config = self.changes._scope(target_id)
        raw = self.changes._git(root, ["for-each-ref", "--sort=refname",
            "--format=%(refname)%00%(symref)%00%(HEAD)", "refs/heads/", "refs/remotes/"], config)
        if len(raw) > 2_000_000:
            raise ValueError("分支目录过大，请在原Git客户端查看或手动填写分支")
        branches = []
        for line in raw.decode("utf-8", errors="replace").splitlines():
            ref, symbolic, marker = line.split("\0")
            if symbolic:
                continue
            local = ref.startswith("refs/heads/")
            branches.append({"ref": ref, "name": ref.removeprefix("refs/heads/" if local else "refs/remotes/"),
                             "kind": "local" if local else "remote", "current": marker == "*"})
        branches.sort(key=lambda item: (not item["current"], item["kind"], item["name"].casefold()))
        return {"targetId": target_id, "branches": branches, "asOf": datetime.now(timezone.utc).isoformat(),
                "note": "此工程所属仓库的本地与已缓存远端分支；不联网、不切换。选择后仍须确认审查。"}

    def _commit(self, root, config, commit):
        if not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", commit):
            raise ValueError("请选择有效的完整提交编号")
        resolved = self.changes._git(root, ["rev-parse", "--verify", commit + "^{commit}"], config).decode().strip()
        # Do not expose arbitrary dangling objects or other branches via a supplied hash.
        if resolved != commit or self.changes._git(root, ["rev-list", "--max-count=1", commit, "--not", "HEAD"], config):
            raise ValueError("该提交不在当前分支历史中，请刷新记录")
        return resolved

    def list(self, target_id, anchor="", offset=0):
        if not 0 <= offset <= 100_000:
            raise ValueError("请选择有效的历史页码")
        root, _, config = self.changes._scope(target_id)
        branch = self.changes._git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], config, allowed=(0, 1)).decode().strip()
        head = self.changes._git(root, ["rev-parse", "--verify", "HEAD"], config, allowed=(0, 128)).decode().strip()
        anchor = self._commit(root, config, anchor) if anchor else head
        records = []
        if anchor:
            raw = self.changes._git(root, ["log", "--first-parent", "--encoding=UTF-8", "-z",
                "--format=%H%x00%an%x00%aI%x00%s", f"--max-count={PAGE_SIZE + 1}", f"--skip={offset}", anchor, "--", "."], config)
            if len(raw) > 2_000_000:
                raise ValueError("提交记录过大，请在原Git客户端查看")
            parts = raw.decode("utf-8", errors="replace").removesuffix("\0").split("\0") if raw else []
            for index in range(0, len(parts) - 3, 4):
                sha, author, date, subject = parts[index:index + 4]
                records.append({"id": sha, "author": author[:200], "date": date, "subject": subject[:1000]})
        shallow = self.changes._git(root, ["rev-parse", "--is-shallow-repository"], config).strip() == b"true"
        return {"targetId": target_id, "branch": branch or None, "head": head or None, "anchor": anchor or None,
                "detached": bool(head and not branch), "shallow": shallow, "commits": records[:PAGE_SIZE],
                "offset": offset, "limit": PAGE_SIZE, "hasMore": len(records) > PAGE_SIZE,
                "asOf": datetime.now(timezone.utc).isoformat()}

    def _files(self, root, prefix, config, commit):
        parents = self.changes._git(root, ["show", "--no-patch", "--format=%P", commit], config).decode().split()
        parent = parents[0] if parents else None
        args = ["diff", parent, commit] if parent else ["diff-tree", "--root", "--no-commit-id", "-r", commit]
        raw = self.changes._git(root, [*args, "--raw", "-z", "--no-renames", "--", "."], config)
        if len(raw) > 4_000_000:
            raise ValueError("提交文件过多，请缩小所选工程范围")
        parts = raw.split(b"\0")
        files = []
        for index in range(0, len(parts) - 1, 2):
            header, full_path = parts[index].decode().split(), os.fsdecode(parts[index + 1])
            status = header[-1]
            if not full_path.startswith(prefix):
                continue
            name = full_path[len(prefix):]
            if not self.changes.files._visible(name):
                continue
            # Check historical tree modes, not today's working files (deleted files remain readable).
            mode = header[0][1:] if status == "D" else header[1]
            if mode not in {"100644", "100755"}:
                continue
            files.append({"path": name, "status": status})
        return parent, files

    def files(self, target_id, commit, offset=0):
        if not 0 <= offset <= 1_000_000:
            raise ValueError("请选择有效的提交文件页码")
        root, prefix, config = self.changes._scope(target_id)
        self._commit(root, config, commit)
        parent, files = self._files(root, prefix, config, commit)
        return {"targetId": target_id, "commitId": commit, "parentId": parent, "files": files[offset:offset + MAX_FILES],
                "offset": offset, "limit": MAX_FILES, "total": len(files), "hasMore": offset + MAX_FILES < len(files)}

    def diff(self, target_id, commit, name):
        root, prefix, config = self.changes._scope(target_id)
        self._commit(root, config, commit)
        parent, files = self._files(root, prefix, config, commit)
        if not any(file["path"] == name for file in files):
            raise ValueError("请选择此提交中可读的文本/代码文件")
        args = ["diff", parent, commit] if parent else ["diff-tree", "--root", "--no-commit-id", "-r", commit]
        raw = self.changes._git(root, [*args, "-p", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
            "--relative", "--unified=3", "--", name], config)
        truncated = len(raw) > MAX_DIFF_BYTES
        if truncated:
            raw = raw[:MAX_DIFF_BYTES].rsplit(b"\n", 1)[0] + b"\n"
        return {"targetId": target_id, "commitId": commit, "path": name, "diff": raw.decode("utf-8", errors="replace"),
                "binary": b"Binary files " in raw, "truncated": truncated}
