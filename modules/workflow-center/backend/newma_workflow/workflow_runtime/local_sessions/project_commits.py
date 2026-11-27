"""Explicit commits of a reviewed index snapshot. No worktree writes or project hooks."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

from .project_changes import ProjectChanges, MAX_DIFF_BYTES, MAX_FILES
from .project_files import ProjectFileConflict


class ProjectCommits:
    def __init__(self, changes: ProjectChanges):
        self.changes = changes

    def _scope(self, target_id):
        if not self.changes.files.targets.get(target_id, {}).get("editable"):
            raise PermissionError("此工程未开放提交")
        root, prefix, config = self.changes._scope(target_id)
        repo = Path(os.fsdecode(self.changes._git(root, ["rev-parse", "--show-toplevel"])).strip())
        index = Path(os.fsdecode(self.changes._git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).strip())
        config += ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
                   "-c", "maintenance.auto=false", "-c", "gc.auto=0"]
        return repo, prefix, config, index

    @contextmanager
    def _snapshot(self, repo, config, index):
        with TemporaryDirectory(prefix="newma-git-index-") as folder:
            temporary = Path(folder) / "index"
            if index.exists():
                shutil.copyfile(index, temporary)
            else:
                self.changes._git(repo, ["read-tree", "--empty"], config, index_file=temporary)
            yield temporary

    def _preview(self, target_id, repo, prefix, config, index):
        def git(*args, **kwargs):
            return self.changes._git(repo, list(args), config, index_file=index, **kwargs)

        branch = git("symbolic-ref", "--quiet", "HEAD", allowed=(0, 1)).decode().strip()
        if not branch.startswith("refs/heads/"):
            raise ValueError("分离HEAD不可从看板提交，请先在原Git客户端选择分支")
        for name in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"):
            state = Path(os.fsdecode(git("rev-parse", "--path-format=absolute", "--git-path", name)).strip())
            if state.exists():
                raise ProjectFileConflict("工程正处于合并、变基或拣选中，请先在原Git客户端完成")
        head = git("rev-parse", "--verify", "HEAD", allowed=(0, 128)).decode().strip() or None
        raw = git("diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv")
        if len(raw) > 4_000_000:
            raise ValueError("暂存区过大，请使用原Git客户端提交")
        parts = raw.split(b"\0")
        files = []
        for position in range(0, len(parts) - 1, 2):
            header, path = parts[position].decode().split(), os.fsdecode(parts[position + 1])
            mode = header[0][1:] if header[-1] == "D" else header[1]
            if header[-1] == "U":
                raise ProjectFileConflict("暂存区存在合并冲突，请先处理")
            if (not path.startswith(prefix) or not self.changes.files._visible(path[len(prefix):])
                    or mode not in {"100644", "100755"}):
                raise ValueError("暂存区包含当前工程外、不可展示或特殊类型的文件；请使用原Git客户端提交")
            files.append({"path": path[len(prefix):], "status": header[-1]})
        if len(files) > MAX_FILES:
            raise ValueError("暂存文件超过200项，请使用原Git客户端提交")
        patch = git("diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--relative=" + prefix, "--unified=3")
        if len(patch) > MAX_DIFF_BYTES or b"Binary files " in patch:
            raise ValueError("暂存差异超过500KB或含二进制内容，无法完整预览；请使用原Git客户端提交")
        try:
            diff = patch.decode("utf-8")
        except UnicodeError:
            raise ValueError("暂存差异不是UTF-8文本，请使用原Git客户端提交") from None
        tree = git("write-tree").decode().strip()
        return {"targetId": target_id, "branch": branch, "head": head, "tree": tree,
                "files": files, "diff": diff, "asOf": datetime.now(timezone.utc).isoformat()}

    def preview(self, target_id):
        repo, prefix, config, index = self._scope(target_id)
        with self._snapshot(repo, config, index) as temporary:
            return self._preview(target_id, repo, prefix, config, temporary)

    def commit(self, target_id, expected_head, expected_tree, expected_branch, message):
        if not message.strip() or len(message) > 8000 or "\0" in message:
            raise ValueError("请填写1至8000字的提交说明，不能包含空字符")
        repo, prefix, config, index = self._scope(target_id)
        lock = index.with_name(index.name + ".lock")
        try:
            descriptor = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            raise ProjectFileConflict("其他Git操作正在占用暂存区，请稍后重新预览") from None
        try:
            with os.fdopen(descriptor, "wb"), self._snapshot(repo, config, index) as temporary:
                preview = self._preview(target_id, repo, prefix, config, temporary)
                if (preview["head"], preview["tree"], preview["branch"]) != (expected_head, expected_tree, expected_branch):
                    raise ProjectFileConflict("分支、HEAD或暂存内容已变化，请重新预览并确认")
                if not preview["files"]:
                    raise ProjectFileConflict("没有待提交的暂存内容，请刷新改动")
                try:
                    self.changes._git(repo, ["var", "GIT_AUTHOR_IDENT"], config)
                    self.changes._git(repo, ["var", "GIT_COMMITTER_IDENT"], config)
                except ValueError:
                    raise ValueError("请先在原Git客户端配置提交作者的姓名和邮箱") from None
                # Build exactly the reviewed tree, then compare-and-swap the fixed
                # branch, not whichever branch HEAD might point to a moment later.
                # The original index is never replaced or refreshed.
                commit_id = self.changes._git(repo, ["commit-tree", expected_tree, *(["-p", expected_head] if expected_head else [])], config,
                    input_data=(message.strip() + "\n").encode("utf-8"), operation="Git提交").decode().strip()
                branch = self.changes._git(repo, ["symbolic-ref", "--quiet", "HEAD"], config, allowed=(0, 1)).decode().strip()
                if branch != expected_branch:
                    raise ProjectFileConflict("当前分支已变化，请重新预览并确认")
                self.changes._git(repo, ["update-ref", "--no-deref", "-m", "commit: " + message.strip().splitlines()[0][:200],
                    expected_branch, commit_id, expected_head or "0" * len(expected_tree)], config,
                    input_data=b"", operation="分支更新")
                return {"targetId": target_id, "status": "committed", "commitId": commit_id, "branch": expected_branch}
        finally:
            lock.unlink()
