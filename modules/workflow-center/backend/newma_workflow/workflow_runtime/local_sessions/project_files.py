"""Explicit project-file selection, reusing task-owned attachment snapshots."""
from __future__ import annotations

import subprocess
import asyncio
import json
import os
import stat
import tempfile
import ctypes
import errno
import sys
import re
from urllib.parse import unquote, urlsplit
from pathlib import Path, PurePosixPath

from .attachments import MAX_TEXT, MAX_FILE_BYTES, TEXT_SUFFIXES, image_mime

PREVIEW_CHARACTERS = 12000
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
ARTIFACT_TYPES = {".pdf": "application/pdf", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}
MAX_ARTIFACT_BYTES = 50 * 1024 * 1024
EXCLUDED = {"node_modules", "dist", "build", "vendor", "runtime", "__pycache__", "coverage"}


def _subsequence_score(text, term):
    cursor, start = 0, None
    for character in term:
        index = text.find(character, cursor)
        if index < 0:
            return None
        if start is None:
            start = index
        cursor = index + 1
    return cursor - start - len(term), start


def _file_term_score(path, basename, term):
    if basename == term:
        return 0, 0, 0
    if basename.startswith(term):
        return 1, 0, 0
    index = basename.find(term)
    if index >= 0:
        return 2, 0, index
    index = path.find(term)
    if index >= 0:
        return 3, 0, index
    score = _subsequence_score(basename, term)
    if score is not None:
        return 4, *score
    score = _subsequence_score(path, term)
    return (5, *score) if score is not None else None


class ProjectFileConflict(ValueError):
    pass


class ProjectFileUnconfirmed(ValueError):
    pass


def rename_exclusive(source, destination):
    """Atomic file rename that cannot replace an existing destination."""
    if os.name == "nt":
        return os.rename(source, destination)  # Windows rename is no-replace.
    library = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin":
        rename = library.renamex_np
        rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        result = rename(os.fsencode(source), os.fsencode(destination), 0x00000004)  # RENAME_EXCL
    elif sys.platform.startswith("linux") and hasattr(library, "renameat2"):
        rename = library.renameat2
        rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        result = rename(-100, os.fsencode(source), -100, os.fsencode(destination), 1)  # AT_FDCWD / RENAME_NOREPLACE
    else:
        raise ValueError("本机不支持不覆盖重命名，请使用原文件管理器")
    if result:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


class ProjectFiles:
    def __init__(self, targets, attachments):
        self.targets, self.attachments = targets, attachments

    def _root(self, target_id):
        target = self.targets.get(target_id, {})
        if not target.get("workspace"):
            raise ValueError("请选择服务端已配置的工程目录")
        root = Path(target["workspace"]).resolve()
        if not root.is_dir():
            raise ValueError("工程目录当前不可用")
        return root

    @staticmethod
    def _visible(name, suffixes=TEXT_SUFFIXES):
        path = PurePosixPath(name)
        return (not path.is_absolute() and ".." not in path.parts
                and not any(part.startswith(".") or part in EXCLUDED for part in path.parts)
                and path.name.lower() not in {"credentials.json", "secrets.json", "secrets.yaml", "secrets.yml"}
                and path.suffix.lower() in suffixes)

    def _paths(self, root, suffixes=TEXT_SUFFIXES):
        # Honor project ignore rules, don't follow links or read file contents.
        args = ["rg", "--files", "--null"]
        for name in sorted(EXCLUDED):
            args += ["--glob", "!" + name + "/**"]
        try:
            result = subprocess.run(args, cwd=root, capture_output=True, timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            raise ValueError("工程文件索引暂不可用，请确认已安装 ripgrep 后重试") from None
        if result.returncode not in (0, 1):
            raise ValueError("工程文件索引读取失败")
        return sorted(name for raw in result.stdout.split(b"\0") if raw
                      and self._visible(name := raw.decode("utf-8", errors="replace"), suffixes))

    def search(self, target_id, query=""):
        root = self._root(target_id)
        terms = query.strip().casefold().split()
        matches = []
        for name in self._paths(root):
            path = name.casefold()
            basename = path.rsplit("/", 1)[-1]
            scores = [_file_term_score(path, basename, term) for term in terms]
            if any(score is None for score in scores):
                continue
            rank = (max((score[0] for score in scores), default=0),
                    sum(score[0] for score in scores), sum(score[1] for score in scores),
                    sum(score[2] for score in scores), len(name), name)
            matches.append((rank, name))
        matches.sort()
        return {"files": [name for _, name in matches[:60]], "hasMore": len(matches) > 60, "matchMode": "fuzzy"}

    def directory(self, target_id, directory="", offset=0):
        root = self._root(target_id)
        if directory and (directory == "." or str(PurePosixPath(directory)) != directory or not self._visible(directory + "/file.ts")):
            raise ValueError("请选择工程内的可浏览目录")
        folder = (root / directory).resolve()
        if not folder.is_relative_to(root) or not folder.is_dir():
            raise ValueError("工程目录不存在或不可浏览")
        if type(offset) is not int or offset < 0:
            raise ValueError("目录分页位置无效")
        prefix = directory + "/" if directory else ""
        entries = {}
        for path in self._paths(root):
            if not path.startswith(prefix):
                continue
            name, separator, _ = path[len(prefix):].partition("/")
            entries[name] = {"name": name, "path": prefix + name, "kind": "directory" if separator else "file"}
        ordered = sorted(entries.values(), key=lambda item: (item["kind"] != "directory", item["name"].casefold(), item["name"]))
        end = offset + 100
        return {"directory": directory, "entries": ordered[offset:end], "total": len(ordered),
                "nextOffset": end if end < len(ordered) else None}

    async def search_content(self, target_id, query, case_sensitive=False, disconnected=None):
        root = self._root(target_id)
        if not query or len(query) > 200 or any(c in query for c in ("\n", "\r", "\x00")):
            raise ValueError("请输入1–200字的单行搜索词，按字面匹配")
        args = ["rg", "--no-config", "--json", "--fixed-strings", "--sort", "path", "--max-filesize", "2M", "--no-follow"]
        if not case_sensitive:
            args.append("--ignore-case")
        for suffix in sorted(TEXT_SUFFIXES):
            args += ["--type-add", "desktext:*" + suffix, "--type-add", "desktext:*" + suffix.upper()]
        args += ["--type", "desktext"]
        args += ["--glob", "!**/.*", "--glob", "!**/.*/**"]
        for name in sorted(EXCLUDED):
            args += ["--glob", "!**/" + name + "/**"]
        for name in ("credentials.json", "secrets.json", "secrets.yaml", "secrets.yml"):
            args += ["--iglob", "!" + name]
        args += ["--", query, "."]
        matches, stopped, process = [], None, None
        try:
            async with asyncio.timeout(6):
                process = await asyncio.create_subprocess_exec(*args, cwd=root, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.DEVNULL, limit=16 * 1024 * 1024)
                while raw := await process.stdout.readline():
                    if disconnected and await disconnected():
                        return {"matches": [], "stopped": None}
                    event = json.loads(raw)
                    if event.get("type") != "match":
                        continue
                    data = event["data"]
                    name = data["path"].get("text", "").removeprefix("./")
                    line = data["lines"].get("text")
                    if not self._visible(name) or line is None or "\x00" in line or not (root / name).resolve().is_relative_to(root):
                        continue
                    if len(matches) == 100:
                        stopped = "limit"
                        break
                    # ripgrep byte offsets -> Python characters -> browser UTF-16.
                    hit = data["submatches"][0]
                    encoded = line.encode("utf-8")
                    before = encoded[:hit["start"]].decode("utf-8")
                    selected = encoded[hit["start"]:hit["end"]].decode("utf-8")
                    start = max(0, len(before) - 60)
                    preview = line[start:len(before) + len(selected) + 120].rstrip("\r\n")
                    offset = len(before[start:].encode("utf-16-le")) // 2
                    matches.append({"path": name, "line": data["line_number"],
                        "column": len(before.encode("utf-16-le")) // 2 + 1, "matchText": selected,
                        "preview": preview, "matchStart": offset, "matchEnd": offset + len(selected.encode("utf-16-le")) // 2})
                if not stopped and await process.wait() not in (0, 1):
                    raise ValueError("部分工程文件无法搜索，请检查文件访问状态")
        except TimeoutError:
            stopped = "timeout"
        except OSError:
            raise ValueError("工程搜索暂不可用，请确认已安装 ripgrep") from None
        finally:
            if process and process.returncode is None:
                try:
                    process.terminate()
                except ProcessLookupError:
                    pass
                await process.communicate()
        return {"matches": matches, "stopped": stopped}

    def _read(self, target_id, name, *, allow_empty=False):
        root = self._root(target_id)
        if not self._visible(name) or name not in self._paths(root):
            raise ValueError("该文件不可引用；仅支持工程内未忽略的文本/代码文件")
        path = (root / name).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            raise ValueError("该文件不属于所选工程")
        before = path.stat()
        if before.st_size > 2 * 1024 * 1024:
            raise ValueError("工程文本文件不超过2MB")
        with path.open("rb") as file:
            data = file.read(2 * 1024 * 1024 + 1)
        after = path.stat()
        if before.st_mtime_ns != after.st_mtime_ns or before.st_size != after.st_size or len(data) > 2 * 1024 * 1024:
            raise ValueError("文件刚刚发生变更，请重新预览")
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError:
            raise ValueError("此文件不是UTF-8文本，请通过附件上传") from None
        if (not text and not allow_empty) or "\x00" in text:
            raise ValueError("此文件为空或不是可读取的文本")
        modified = f"{after.st_mtime_ns}:{after.st_size}"
        return data, text, modified

    def _reference_location(self, target_id, reference):
        """Resolve a reply link inside its original configured workspace."""
        if not reference or len(reference) > 4096:
            raise ValueError("文件引用为空或过长")
        if reference.startswith("file:"):
            parsed = urlsplit(reference)
            if parsed.netloc not in ("", "localhost") or parsed.query:
                raise ValueError("仅可查看本机工程文件")
            reference = parsed.path + ("#" + parsed.fragment if parsed.fragment else "")
        name = unquote(reference)
        line, column = 1, 1
        match = re.search(r"(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?)$", name)
        if match:
            line = int(match[1] or match[3])
            column = int(match[2] or match[4] or 1)
            name = name[:match.start()]
        if (not name or name.startswith("//") or "\\" in name or ":" in name
                or "?" in name or "#" in name or any(ord(c) < 32 for c in name)
                or ".." in PurePosixPath(name).parts or not 1 <= line <= 10_000_000 or not 1 <= column <= 10_000_000):
            raise ValueError("无效的工程文件引用")
        path = Path(name)
        if path.is_absolute():
            try:
                name = path.relative_to(self._root(target_id)).as_posix()
            except ValueError:
                raise ValueError("引用文件不属于原会话工程") from None
        else:
            name = PurePosixPath(name).as_posix()
        return name, line, column

    def reference(self, target_id, reference):
        name, line, column = self._reference_location(target_id, reference)
        return {**self.document(target_id, name), "line": line, "column": column,
                "targetLabel": self.targets[target_id].get("label", target_id)}

    def image(self, target_id, reference):
        name, _, _ = self._reference_location(target_id, reference)
        root = self._root(target_id)
        if not self._visible(name, IMAGE_SUFFIXES) or name not in self._paths(root, IMAGE_SUFFIXES):
            raise ValueError("仅可预览工程内未忽略的PNG/JPEG/GIF/WebP图片")
        path = (root / name).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            raise ValueError("图片不属于原会话工程")
        before = path.stat()
        if before.st_size > MAX_FILE_BYTES:
            raise ValueError("图片预览不超过10MB，请先缩小图片")
        with path.open("rb") as file:
            data = file.read(MAX_FILE_BYTES + 1)
        after = path.stat()
        if before.st_mtime_ns != after.st_mtime_ns or before.st_size != after.st_size or len(data) > MAX_FILE_BYTES:
            raise ValueError("图片刚刚发生变更，请重新打开")
        mime = image_mime(data)
        if not mime:
            raise ValueError("此文件不是可预览的PNG/JPEG/GIF/WebP图片")
        return data, mime

    def artifact(self, target_id, reference):
        """Read only recognized outputs from the same bounded project as code links."""
        name, _, _ = self._reference_location(target_id, reference)
        root = self._root(target_id)
        if not self._visible(name, ARTIFACT_TYPES) or name not in self._paths(root, ARTIFACT_TYPES):
            raise ValueError("仅可打开原工程内未忽略的 PDF 或 Office 成果")
        path = (root / name).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            raise ValueError("成果文件不属于原会话工程")
        before = path.stat()
        if before.st_size > MAX_ARTIFACT_BYTES:
            raise ValueError("成果文件不超过50MB，请在原应用中打开")
        with path.open("rb") as file:
            data = file.read(MAX_ARTIFACT_BYTES + 1)
        after = path.stat()
        if before.st_mtime_ns != after.st_mtime_ns or before.st_size != after.st_size or len(data) > MAX_ARTIFACT_BYTES:
            raise ValueError("成果文件刚刚发生变更，请重新打开")
        suffix = PurePosixPath(name).suffix.lower()
        signature = b"%PDF-" if suffix == ".pdf" else b"PK\x03\x04"
        if not data.startswith(signature):
            raise ValueError("文件内容与所标格式不符，请在原应用中核验")
        return data, ARTIFACT_TYPES[suffix]

    def document_probe(self, target_id, name):
        """Authorize once, then stat only the selected file; never read its body."""
        root = self._root(target_id)
        if not self._visible(name) or name not in self._paths(root):
            raise ValueError("该文件不可监测；仅支持工程内未忽略的文本/代码文件")

        def probe():
            if self._root(target_id) != root:
                raise ValueError("工程目录已变化，请重新打开工程编辑器")
            path = (root / name).resolve()
            if not path.is_relative_to(root):
                raise ValueError("文件已离开所选工程")
            try:
                info = path.stat()
            except FileNotFoundError:
                return None
            if not stat.S_ISREG(info.st_mode):
                raise ValueError("该路径不再是文本文件")
            return f"{info.st_mtime_ns}:{info.st_size}", info.st_ino, info.st_ctime_ns

        probe()
        return probe

    def document(self, target_id, name):
        data, text, modified = self._read(target_id, name, allow_empty=True)
        crlf = "\r\n" in text
        remainder = text.replace("\r\n", "")
        mixed = "\r" in remainder or crlf and "\n" in remainder
        editable = bool(self.targets[target_id].get("editable")) and not mixed
        return {"targetId": target_id, "path": name, "modified": modified, "size": len(data),
                "text": text.replace("\r\n", "\n"), "editable": editable,
                "newline": "mixed" if mixed else "crlf" if crlf else "lf", "bom": data.startswith(b"\xef\xbb\xbf"),
                "note": "混合换行文件仅可查看，请在原编辑器处理" if mixed else "" if editable else "此工程尚未开放文件编辑"}

    def _write_path(self, target_id, name):
        if not self.targets.get(target_id, {}).get("editable"):
            raise PermissionError("此工程尚未开放文件编辑")
        root = self._root(target_id)
        if (not self._visible(name) or str(PurePosixPath(name)) != name or "\\" in name
                or any(ord(char) < 32 for char in name)):
            raise ValueError("请填写工程内可编辑的相对文本文件路径，不含隐藏目录或系统文件")
        path = root / name
        if not path.parent.is_dir():
            raise ValueError("父目录不存在，请先选择已有目录；不会自动创建目录")
        if any(part.is_symlink() for part in [path, *path.parents] if part != root and part.is_relative_to(root)):
            raise ValueError("链接文件和链接目录仅可查看，不执行文件操作")
        return root, path

    def _destination(self, target_id, name):
        root, path = self._write_path(target_id, name)
        result = subprocess.run(["git", "-c", "core.fsmonitor=false", "check-ignore", "--quiet", "--no-index", "--", name],
                                cwd=root, capture_output=True, timeout=5)
        if result.returncode == 0:
            raise ValueError("目标路径被工程忽略规则排除，请选择可编辑路径")
        if result.returncode not in (1, 128):
            raise ValueError("目标路径的忽略规则暂不可核验")
        return path

    def _operation_result(self, target_id, name):
        try:
            return self.document(target_id, name)
        except (ValueError, OSError):
            raise ProjectFileUnconfirmed("文件操作已提交，但目标回读未确认；请核验目标路径，不要重复操作") from None

    def create(self, target_id, name):
        path = self._destination(target_id, name)
        try:
            descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
        except FileExistsError:
            raise ProjectFileConflict("目标文件已存在，未覆盖；请打开已有文件或选择其他名称") from None
        os.close(descriptor)
        return self._operation_result(target_id, name)

    def rename(self, target_id, name, modified, destination):
        _, source = self._write_path(target_id, name)
        target = self._destination(target_id, destination)
        if name == destination:
            raise ValueError("新路径必须与原路径不同")
        if self._read(target_id, name, allow_empty=True)[2] != modified:
            raise ProjectFileConflict("原文件已被其他工具修改，未重命名；请读取磁盘版本")
        try:
            rename_exclusive(source, target)
        except FileExistsError:
            raise ProjectFileConflict("目标路径已存在，未重命名或覆盖") from None
        except OSError as error:
            if error.errno == errno.ENOTEMPTY:
                raise ProjectFileConflict("目标路径已存在，未重命名或覆盖") from None
            raise
        return self._operation_result(target_id, destination)

    def save(self, target_id, name, modified, text):
        if not self.targets.get(target_id, {}).get("editable"):
            raise PermissionError("此工程尚未开放文件编辑")
        data, original, actual = self._read(target_id, name, allow_empty=True)
        if actual != modified:
            raise ProjectFileConflict("文件已被其他工具修改，未覆盖；请读取磁盘版本后合并")
        if "\x00" in text or "\r" in text:
            raise ValueError("请使用UTF-8文本和标准编辑器换行")
        crlf = "\r\n" in original
        remainder = original.replace("\r\n", "")
        if "\r" in remainder or crlf and "\n" in remainder:
            raise ValueError("混合换行文件仅可查看，请在原编辑器处理")
        encoded = (text.replace("\n", "\r\n") if crlf else text).encode("utf-8")
        if data.startswith(b"\xef\xbb\xbf"):
            encoded = b"\xef\xbb\xbf" + encoded
        if len(encoded) > 2 * 1024 * 1024:
            raise ValueError("工程文本文件不超过2MB")
        root = self._root(target_id)
        path = root / name
        if any(part.is_symlink() for part in [path, *path.parents] if part != root and part.is_relative_to(root)):
            raise ValueError("链接文件仅可查看，不写入链接或替换链接")
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".desk-edit-", delete=False) as file:
                temporary = Path(file.name)
                os.fchmod(file.fileno(), stat.S_IMODE(path.stat().st_mode))
                file.write(encoded)
                file.flush()
                os.fsync(file.fileno())
            if self._read(target_id, name, allow_empty=True)[2] != modified:
                raise ProjectFileConflict("保存前文件再次变化，未覆盖；请读取磁盘版本后合并")
            os.replace(temporary, path)
        finally:
            if temporary and temporary.exists():
                temporary.unlink()
        # The client receives a fresh full read, not its submitted buffer.
        return self.document(target_id, name)

    def preview(self, target_id, name):
        data, text, modified = self._read(target_id, name)
        return {"targetId": target_id, "path": name, "modified": modified, "size": len(data),
                "text": text[:PREVIEW_CHARACTERS], "previewTruncated": len(text) > PREVIEW_CHARACTERS,
                "truncated": len(text) > MAX_TEXT, "characters": len(text)}

    def snapshot(self, task_id, target_id, name, modified):
        data, _, actual = self._read(target_id, name)
        if modified != actual:
            raise ValueError("文件已变更，请重新预览后加入")
        return self.attachments.put(task_id, Path(name).name, data,
                                    source={"targetId": target_id, "path": name, "modified": actual})
