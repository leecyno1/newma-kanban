"""Resume adapters, not a second Agent engine. Never write native transcripts."""
from __future__ import annotations

import json
import hashlib
import os
import subprocess
import threading
import time
import uuid

from .catalog import executable, iso
from .receipt_store import ReceiptStore
from .models import RESUME_TOOLS, valid_model
from .reply_stream import ReplyStream
from .reply_process import ReplyProcess, ReplyStopped


def command_for(card, binary):
    sid = card["nativeId"]
    model = card.get("requestedModel", "")
    if model and (not valid_model(model) or card["tool"] not in RESUME_TOOLS):
        raise ValueError("模型标识或工具不支持")
    selection = ["--model", model] if model else []
    if card["tool"] == "codex":
        return [binary, "exec", "resume", "--json", "--skip-git-repo-check",
                "-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"', *selection, sid, "-"]
    if card["tool"] == "claude":
        return [binary, "--resume", sid, "--print", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "plan",
                "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', *selection]
    if card["tool"] == "qoder":
        return [binary, "--resume", sid, "--print", "--output-format", "stream-json", "--include-partial-messages", "--permission-mode", "default",
                "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', *selection]
    raise ValueError("该工具暂不支持看板续聊")


def parse_result(raw, card):
    rows = []
    try:
        value = json.loads(raw)
        rows = value if isinstance(value, list) else [value]
    except ValueError:
        for line in raw.splitlines():
            try:
                rows.append(json.loads(line))
            except ValueError:
                continue
    ids, answers = set(), []
    failed = False
    for row in rows:
        if not isinstance(row, dict):
            continue
        sid = row.get("session_id") or row.get("sessionId") or row.get("thread_id")
        if sid:
            ids.add(sid)
        if row.get("is_error") or row.get("type") in ("turn.failed", "error"):
            failed = True
        if isinstance(row.get("result"), str):
            answers.append(row["result"])
        item = row.get("item", {})
        if row.get("type") == "item.completed" and item.get("type") == "agent_message":
            answers.append(item.get("text", ""))
    if ids != {card["nativeId"]}:
        raise ValueError("工具未确认原会话身份，结果未确认；请检查原工具，勿自动重发")
    if failed or not any(answers):
        raise ValueError("工具未返回成功结论；请检查原会话，勿自动重发")
    return "\n\n".join(answers)[-40000:]


class Replies:
    def __init__(self, runner=None, *, store_path=None, codex_live=None):
        self.store = ReceiptStore(store_path) if store_path else None
        self.jobs = {job["id"]: job for job in self.store.load()} if self.store else {}
        self.requests = {job["_requestId"]: job["id"] for job in self.jobs.values()}
        self.lock = threading.Lock()
        self.controls = {}
        self.runner = runner
        self.codex_live = codex_live

    def lookup(self, request_id, session_id, text, model=None):
        with self.lock:
            return self._lookup(request_id, session_id, text, model)

    def _lookup(self, request_id, session_id, text, model=None):
        previous = self.requests.get(request_id)
        if not previous:
            return None
        job = self.jobs[previous]
        if job["sessionId"] != session_id or job["_textDigest"] != hashlib.sha256(text.encode()).hexdigest() or job.get("requestedModel", "") != (model or ""):
            raise ValueError("请求标识已用于其他消息或模型")
        return self.public(job)

    def get(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            return self.public(job) if job else None

    def get_request(self, session_id, request_id):
        with self.lock:
            job = self.jobs.get(self.requests.get(request_id))
            return self.public(job) if job and job["sessionId"] == session_id else None

    def latest_by_session(self):
        with self.lock:
            result = {}
            for job in self.jobs.values():
                previous = result.get(job["sessionId"])
                rank = {"running": 2, "unconfirmed": 1}.get(job["status"], 0)
                previous_rank = {"running": 2, "unconfirmed": 1}.get(previous["status"], 0) if previous else -1
                if rank >= previous_rank:
                    result[job["sessionId"]] = {**self.public(job), "answer": ""}
            return result

    def review(self, session_id, note, *, request_id=None, job_id=None):
        with self.lock:
            job = self.jobs.get(self.requests.get(request_id)) if request_id else self.jobs.get(job_id)
            if not job or job["sessionId"] != session_id:
                raise KeyError("回执不存在")
            if job["status"] == "reviewed" and job.get("reviewNote") == note:
                return self.public(job)
            if not self.store:
                raise ValueError("回执库不可持久保存，暂不能记录人工核验")
            if job["status"] != "unconfirmed" or any(j["sessionId"] == session_id and j["status"] == "running" for j in self.jobs.values()):
                raise ValueError("回执状态已变化或仍有任务运行，请重新核验")
            reviewed = {**job, "status": "reviewed", "reviewNote": note, "reviewedAt": iso(time.time())}
            self._save(reviewed)
            job.update(reviewed)
            return self.public(job)

    def review_missing(self, session_id, request_id, text, model, note):
        with self.lock:
            digest = hashlib.sha256(text.encode()).hexdigest()
            previous = self.jobs.get(self.requests.get(request_id))
            if previous:
                if (previous["sessionId"] == session_id and previous.get("_textDigest") == digest
                    and previous.get("requestedModel", "") == model and previous.get("source") == "local-unreserved"
                    and previous.get("status") == "reviewed" and previous.get("reviewNote") == note):
                    return self.public(previous)
                raise ValueError("请求已有回执或内容不一致，请重新读取")
            if not self.store:
                raise ValueError("回执库不可持久保存，暂不能记录人工核验")
            if any(j["sessionId"] == session_id and j["status"] in {"running", "unconfirmed"} for j in self.jobs.values()):
                raise ValueError("此会话仍有运行或未确认回执，请先核验")
            job = {"id": str(uuid.uuid4()), "sessionId": session_id, "status": "reviewed", "source": "local-unreserved",
                   "reviewNote": note, "reviewedAt": iso(time.time()), "answer": "", "error": "",
                   "requestedModel": model, "_requestId": request_id, "_textDigest": digest}
            self._save(job)
            self.jobs[job["id"]] = job
            self.requests[request_id] = job["id"]
            return self.public(job)

    def cancel(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                raise KeyError(job_id)
            if job["status"] != "running":
                return self.public(job)
            control = self.controls.get(job_id)
            if not control:
                raise ValueError("该轮次不由当前看板进程控制，请在原工具处理")
            if not job.get("stopRequested"):
                self._save({**job, "stopRequested": True})
                job["stopRequested"] = True
            control.stop()
            return self.public(job)

    def _save(self, job):
        if self.store:
            self.store.save(job)

    def submit(self, card, home, text, request_id, model=None):
        with self.lock:
            previous = self._lookup(request_id, card["id"], text, model)
            if previous:
                return previous
            if any(j["sessionId"] == card["id"] and j["status"] == "running" for j in self.jobs.values()):
                raise ValueError("此会话已有看板回复正在处理")
            if any(j["sessionId"] == card["id"] and j["status"] == "unconfirmed" for j in self.jobs.values()):
                raise ValueError("此会话存在未确认投递，请先核验")
            mode = card.get("replyMode", "resume")
            if mode not in {"resume", "steer", "live-start"} or (mode != "resume" and card["tool"] != "codex"):
                raise ValueError("当前原会话连接方式不可用")
            live = mode in {"steer", "live-start"}
            if model and (mode == "steer" or card["tool"] not in RESUME_TOOLS or not valid_model(model)):
                raise ValueError("当前原轮次不能切换模型；消息未发送")
            if live and not self.codex_live:
                raise ValueError("未配置原会话连接")
            binary = None if live else executable(card["tool"], home)
            if not live and not binary:
                raise ValueError("未找到该工具 CLI")
            job_id = str(uuid.uuid4())
            job = {"id": job_id, "sessionId": card["id"], "status": "running", "startedAt": iso(time.time()),
                   "completedAt": None, "answer": "", "error": "", "_requestId": request_id,
                   "_textDigest": hashlib.sha256(text.encode()).hexdigest()}
            job["mode"] = mode
            job["requestedModel"] = model or ""
            # Persist before dispatch. A lost HTTP response must not permit a
            # second model call with the same request ID after a restart.
            self._save(job)
            self.jobs[job_id] = job
            self.requests[request_id] = job_id
            if not live and self.runner is None:
                self.controls[job_id] = ReplyProcess()
            threading.Thread(target=self._work, args=(job, {**card, "requestedModel": model or ""}, binary, text), daemon=True).start()
            return self.public(job)

    def public(self, job):
        return {**{key: value for key, value in job.items() if not key.startswith("_")},
                "canStop": job["status"] == "running" and job["id"] in self.controls and not job.get("stopRequested", False)}

    def _work(self, job, card, binary, text):
        result = dict(job)
        try:
            if job["mode"] == "steer":
                result.update(self.codex_live.steer(card["nativeId"], card["liveTurnId"], text, job["_requestId"]))
                result["status"] = "delivered"
            elif job["mode"] == "live-start":
                result.update(self.codex_live.start(card["nativeId"], text, job["_requestId"], model=job["requestedModel"] or None))
                result["status"] = "delivered"
            else:
                truncated = False
                def mark_truncated(value):
                    nonlocal truncated
                    truncated = value
                def progress(answer):
                    # Volatile preview only. Persist the final receipt once;
                    # never turn partial output into a successful completion.
                    with self.lock:
                        job.update(answer=answer, answerTruncated=truncated)
                    result["answer"] = answer
                    result["answerTruncated"] = truncated
                result["answer"] = (self.runner(card, binary, text) if self.runner
                                    else self._run(card, binary, text, progress, self.controls[job["id"]], mark_truncated))
                result["status"] = "completed"
        except ReplyStopped:
            result.update(status="cancelled", error="")
        except ValueError as error:
            result["error"] = str(error)
            result["status"] = "unconfirmed"
        except Exception:
            result["error"] = "原工具运行失败或连接中断，请检查原会话。不要自动重发。"
            result["status"] = "unconfirmed"
        finally:
            result["completedAt"] = iso(time.time())
            with self.lock:
                self.controls.pop(job["id"], None)
                if job.get("stopRequested"):
                    result["stopRequested"] = True
                try:
                    self._save(result)
                except Exception:
                    result.update(status="unconfirmed", error="回执保存失败；请核对原会话，不要重复发送。")
                job.update(result)

    @staticmethod
    def _run(card, binary, text, progress=lambda answer: None, control=None, progress_truncation=lambda value: None):
        if control:
            control.before_start()
        # Preserve native login/configuration; don't pass tokens or use a shell.
        process = subprocess.Popen(command_for(card, binary), cwd=card["cwd"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env={**os.environ, "NO_COLOR": "1", "TERM": "dumb"})
        if control:
            control.attach(process)
        # Do not turn a UI timeout into cancellation or silently retry a delivered prompt.
        if card["tool"] not in ("codex", "claude", "qoder"):
            stdout, _ = process.communicate(text.encode())
            if control:
                control.check_exit()
            if process.returncode:
                raise ValueError("CLI 返回失败；消息可能已送达。请检查原会话后再操作。")
            return parse_result(stdout.decode("utf-8", errors="replace"), card)
        output = ReplyStream(card)
        # Feed stdin independently so long prompts cannot block stdout draining.
        def write():
            try:
                process.stdin.write(text.encode())
                process.stdin.close()
            except (BrokenPipeError, OSError):
                pass
        writer = threading.Thread(target=write, daemon=True)
        writer.start()
        previous = ("", False)
        for line in process.stdout:
            try:
                output.observe(json.loads(line))
            except (ValueError, UnicodeError):
                continue
            current = (output.text, output.truncated)
            if current != previous:
                previous = current
                progress_truncation(current[1])
                progress(current[0])
        process.wait()
        writer.join()
        process.stdout.close()
        if control:
            control.check_exit()
        if process.returncode:
            raise ValueError("CLI 返回失败；消息可能已送达。请检查原会话后再操作。")
        return output.finish()
