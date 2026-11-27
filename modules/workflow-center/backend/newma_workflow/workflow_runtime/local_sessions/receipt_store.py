"""Local delivery receipts only; native tools retain all conversation history."""
from __future__ import annotations

import fcntl
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path


class ReceiptStore:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = path.with_suffix(path.suffix + ".lock").open("a+b")
        os.chmod(self._lock.name, 0o600)
        try:
            fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self._lock.close()
            raise ValueError("本地回执库已由另一看板服务使用，请复用已有服务") from None
        try:
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, data TEXT NOT NULL)")
            os.chmod(path, 0o600)
        except Exception:
            self.close()
            raise

    def load(self):
        with closing(sqlite3.connect(self.path)) as db:
            jobs = [json.loads(row[0]) for row in db.execute("SELECT data FROM receipts ORDER BY rowid")]
        for job in jobs:
            if job["status"] == "running":
                job.update(status="unconfirmed", error="看板服务曾中断，无法确认原 CLI 是否已完成。请核对原会话；不会自动重发。")
                self.save(job)
        return jobs

    def save(self, job):
        # Store neither prompts nor model output: only identity, status and a
        # prompt digest for idempotency. The original transcript is the evidence.
        data = {**job, "answer": ""}
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("INSERT INTO receipts VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
                       (job["id"], job["_requestId"], json.dumps(data, ensure_ascii=False)))

    def close(self):
        self._lock.close()
