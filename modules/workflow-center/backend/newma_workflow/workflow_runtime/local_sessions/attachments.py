"""Explicitly selected, task-owned file snapshots; never arbitrary host paths."""
from __future__ import annotations

import io
import json
import re
import uuid
from pathlib import Path

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_TEXT = 60000
TEXT_SUFFIXES = {".txt", ".md", ".csv", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".xml", ".html", ".css", ".js", ".jsx", ".ts", ".tsx", ".py", ".sh", ".sql", ".rs", ".go", ".java", ".c", ".h", ".cpp", ".log"}


def image_mime(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    return None


class AttachmentStore:
    def __init__(self, root):
        self.root = Path(root).resolve()

    def put(self, task_id, name, data, *, source=None):
        name = name.replace("\\", "/").split("/")[-1].strip()[:180]
        if not name or not data or len(data) > MAX_FILE_BYTES:
            raise ValueError("请选择非空文件，单个文件不超过10MB")
        suffix = Path(name).suffix.lower()
        text, truncated = "", False
        if mime := image_mime(data):
            kind = "image"
        elif suffix == ".pdf" and data.startswith(b"%PDF-"):
            try:
                from pypdf import PdfReader
            except ImportError:
                raise ValueError("当前服务未安装PDF读取组件，请先转为文本或图片") from None
            try:
                reader = PdfReader(io.BytesIO(data))
                if reader.is_encrypted:
                    raise ValueError("请先解除PDF密码再上传")
                parts, count = [], 0
                for index, page in enumerate(reader.pages):
                    value = page.extract_text() or ""
                    parts.append(value[:MAX_TEXT + 1 - count])
                    count += len(parts[-1])
                    if count > MAX_TEXT:
                        truncated = True
                        break
                text = "\n".join(parts)
            except ValueError:
                raise
            except Exception:
                raise ValueError("PDF无法读取，请转为文本或图片后重试") from None
            if not text.strip():
                raise ValueError("PDF没有可提取文字；扫描件请转为图片，本轮不含OCR")
            kind, mime = "pdf", "application/pdf"
        elif suffix in TEXT_SUFFIXES:
            if len(data) > 2 * 1024 * 1024:
                raise ValueError("文本/代码文件不超过2MB")
            try:
                text = data.decode("utf-8-sig")
            except UnicodeDecodeError:
                raise ValueError("文本文件请使用UTF-8编码") from None
            if "\x00" in text:
                raise ValueError("此文件不是可读取的文本")
            kind, mime = "text", "text/plain; charset=utf-8"
        else:
            raise ValueError("支持PNG/JPEG/GIF/WebP、UTF-8文本/代码及文字PDF")
        truncated = truncated or len(text) > MAX_TEXT
        record = {"id": str(uuid.uuid4()), "taskId": task_id, "name": name, "size": len(data),
                  "kind": kind, "mime": mime, "characters": min(len(text), MAX_TEXT), "truncated": truncated}
        if source:
            record["source"] = source
        folder = self.root / record["id"]
        folder.mkdir(parents=True)
        (folder / "content").write_bytes(data)
        (folder / "metadata.json").write_text(json.dumps({**record, "text": text[:MAX_TEXT]}, ensure_ascii=False))
        return record

    def get(self, task_id, attachment_id):
        if not re.fullmatch(r"[0-9a-f-]{36}", attachment_id):
            raise ValueError("附件不存在或不属于本卡")
        try:
            value = json.loads((self.root / attachment_id / "metadata.json").read_text())
        except (OSError, ValueError):
            raise ValueError("附件不存在或不属于本卡") from None
        if value["taskId"] != task_id or not (self.root / attachment_id / "content").is_file():
            raise ValueError("附件不存在或不属于本卡")
        return value

    def resolve(self, task_id, ids, *, image_max_bytes=None, images_max_bytes=None, image_limit_label='OpenClaw'):
        if len(ids) > 8 or len(set(ids)) != len(ids):
            raise ValueError("每次最多8个不同附件")
        values = [self.get(task_id, aid) for aid in ids]
        images = [v for v in values if v['kind'] == 'image']
        if image_max_bytes is not None and any(v['size'] > image_max_bytes for v in images):
            raise ValueError(f'{image_limit_label} 单张图片不超过 6 MiB，请压缩或更换图片')
        if images_max_bytes is not None and sum(v['size'] for v in images) > images_max_bytes:
            raise ValueError(f'{image_limit_label} 图片合计不超过 16 MiB，请减少图片')
        if sum(v["characters"] for v in values) > 120000:
            raise ValueError("附件文字合计不超过12万字，请减少文件")
        return [{"kind": "image", "name": v["name"], "path": str(self.root / v["id"] / "content")}
                if v["kind"] == "image" else {"kind": "text", "name": v.get("source", {}).get("path", v["name"]), "text": v["text"], "truncated": v["truncated"]}
                for v in values]
