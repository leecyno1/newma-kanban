"""Explicit, scoped access to an existing OpenCode server; never owns its process."""
from __future__ import annotations

import re
import hashlib
import json
from pathlib import Path
from urllib.parse import urlsplit
from uuid import NAMESPACE_URL, uuid5

import httpx

from .native_questions import validate_answers


class OpenCodePreflightError(ValueError):
    """The requested native operation was rejected before any modifying POST."""


class OpenCodePermissionsUnavailable(ValueError):
    """The native server cannot return its pending permission list."""


def question_review(item):
    """Only expose a completely understood question; bind actions to its exact snapshot."""
    raw = json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    review = {"id": item["id"], "questions": [], "canAnswer": False,
              "reviewToken": hashlib.sha256(raw.encode("utf-8")).hexdigest()}
    if set(item) - {"id", "sessionID", "questions", "tool"}:
        return review
    items = item.get("questions")
    if not isinstance(items, list) or not 1 <= len(items) <= 8:
        return review
    prompts = []
    for entry in items:
        if (not isinstance(entry, dict) or set(entry) - {"header", "question", "options", "multiple", "custom"}
                or not isinstance(entry.get("question"), str) or not entry["question"].strip()
                or len(entry["question"]) > 4000 or not isinstance(entry.get("header", ""), str)
                or len(entry.get("header", "")) > 100
                or not isinstance(entry.get("multiple", False), bool)
                or not isinstance(entry.get("custom", True), bool)):
            return review
        options = entry.get("options")
        if (not isinstance(options, list) or len(options) > 32 or any(
                not isinstance(option, dict) or set(option) - {"label", "description"}
                or not isinstance(option.get("label"), str) or not option["label"].strip()
                or len(option["label"]) > 4000 or not isinstance(option.get("description", ""), str)
                or len(option.get("description", "")) > 4000 for option in options)
                or len({option["label"] for option in options}) != len(options)):
            return review
        prompts.append({"header": entry.get("header", ""), "question": entry["question"],
                        "options": [{"label": option["label"], "description": option.get("description", "")} for option in options],
                        "multiple": entry.get("multiple", False), "custom": entry.get("custom", True)})
    return {**review, "questions": prompts, "canAnswer": True}


def permission_review(item):
    """Project an exact review snapshot; truncated/unknown operations cannot be allowed."""
    raw = json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    patterns, metadata, kind = item.get("patterns"), item.get("metadata"), item.get("permission")
    fields = {"id", "sessionID", "permission", "patterns", "always", "metadata", "tool"}
    redacted = False
    def clean(value):
        nonlocal redacted
        if isinstance(value, dict):
            result = {}
            for key, child in value.items():
                if re.search(r"password|secret|api.?key|authorization|token", str(key), re.IGNORECASE):
                    redacted = True
                    result[key] = "[已隐藏]"
                else:
                    result[key] = clean(child)
            return result
        if isinstance(value, list):
            return [clean(child) for child in value]
        return value
    display = json.dumps(clean({key: value for key, value in item.items() if key in fields}), ensure_ascii=False, indent=2)
    incomplete = bool(set(item) - fields) or redacted
    patterns_complete = (isinstance(patterns, list) and len(patterns) <= 20
                         and all(isinstance(value, str) and len(value) <= 500 for value in patterns))
    known = isinstance(metadata, dict) and (
        kind == "bash" and isinstance(metadata.get("command"), str) and bool(metadata["command"].strip())
        or kind == "edit" and isinstance(metadata.get("filepath"), str) and bool(metadata["filepath"])
        and isinstance(metadata.get("diff"), str) and bool(metadata["diff"]))
    truncated = len(display) > 24000
    can_approve = bool(known and patterns_complete and not truncated and not incomplete)
    preview = ({"command": metadata["command"]} if can_approve and kind == "bash" else
               {"filepath": metadata["filepath"], "diff": metadata["diff"]} if can_approve and kind == "edit" else {})
    return {"id": item["id"], "permission": kind[:100],
            "patterns": patterns[:20] if patterns_complete else [],
            "details": display[:24000], "detailsTruncated": truncated, "detailsIncomplete": incomplete,
            "canApprove": can_approve, **preview,
            "reviewToken": hashlib.sha256(raw.encode("utf-8")).hexdigest()}


class OpenCodeLive:
    VERSION = "1.19.4"

    def __init__(self, url: str, username: str, password: str, *, transport=None):
        parsed = urlsplit(url)
        try:
            port = parsed.port
        except ValueError:
            port = None
        if (parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "::1"} or not port
                or parsed.username is not None or parsed.password is not None
                or parsed.path not in {"", "/"} or parsed.query or parsed.fragment
                or not username or not password):
            raise ValueError("仅可连接明确认证的本机 OpenCode 服务")
        self.client = httpx.AsyncClient(base_url=url, auth=(username, password), transport=transport,
                                        timeout=15, trust_env=False, follow_redirects=False)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.client.aclose()  # The original server remains owned by its user.

    async def _request(self, method, path, workspace, body=None, *, query=None, include_headers=False):
        try:
            response = await self.client.request(method, path, params={"directory": str(workspace), **(query or {})},
                **({"json": body} if body is not None else {}))
        except httpx.HTTPError as error:
            raise ValueError("原 OpenCode 连接或结果未确认；请核验会话，不要自动重发") from error
        if not response.is_success:
            if method == "GET" and path == "/permission" and response.status_code == 400:
                raise OpenCodePermissionsUnavailable("原 OpenCode 待审批列表暂不可读，请在原应用检查待确认请求；当前状态未核验，不会自动发送。")
            raise ValueError("原 OpenCode 连接或结果未确认；请核验会话，不要自动重发")
        try:
            data = response.json() if response.content else None
            return (data, response.headers) if include_headers else data
        except ValueError as error:
            raise ValueError("原 OpenCode 连接或结果未确认；请核验会话，不要自动重发") from error

    async def _verified_session(self, session_id, workspace):
        if not isinstance(session_id, str) or not re.fullmatch(r"ses_[A-Za-z0-9_-]{1,250}", session_id):
            raise ValueError("原会话身份无效")
        workspace = Path(workspace)
        if not workspace.is_absolute():
            raise ValueError("原工程路径无效")
        workspace = workspace.resolve()
        health = await self._request("GET", "/global/health", workspace)
        if not isinstance(health, dict) or health.get("healthy") is not True or health.get("version") != self.VERSION:
            raise ValueError("原 OpenCode 版本或运行状态未核验")
        session = await self._request("GET", f"/session/{session_id}", workspace)
        if (not isinstance(session, dict) or session.get("id") != session_id
                or not isinstance(session.get("directory"), str)
                or not Path(session["directory"]).is_absolute()
                or Path(session["directory"]).resolve() != workspace):
            raise ValueError("原会话与工程身份不匹配")
        return workspace, session

    async def snapshot(self, session_id, workspace):
        return await self._snapshot(session_id, workspace, recent=False)

    async def recent_snapshot(self, session_id, workspace):
        return await self._snapshot(session_id, workspace, recent=True)

    async def history_page(self, session_id, workspace, before):
        workspace, _ = await self._verified_session(session_id, workspace)
        messages, headers = await self._request("GET", f"/session/{session_id}/message", workspace,
                                                query={"limit": 100, "before": before}, include_headers=True)
        if not isinstance(messages, list) or len(messages) > 100 or any(not isinstance(item, dict) for item in messages):
            raise ValueError("原端历史窗口暂不可核验")
        cursor = headers.get("x-next-cursor") or None
        if cursor == before:
            raise ValueError("原端历史位置未前进，请刷新")
        return messages, cursor

    async def message(self, session_id, workspace, message_id):
        if not isinstance(message_id, str) or not re.fullmatch(r"msg_[A-Za-z0-9_-]{1,250}", message_id):
            raise ValueError("原消息身份无效")
        workspace, _ = await self._verified_session(session_id, workspace)
        row = await self._request("GET", f"/session/{session_id}/message/{message_id}", workspace)
        await self._verified_session(session_id, workspace)
        if (not isinstance(row, dict) or not isinstance(row.get("info"), dict)
                or row["info"].get("id") != message_id or row["info"].get("sessionID") != session_id
                or not isinstance(row.get("parts"), list)):
            raise ValueError("原消息身份无法核验")
        return row

    async def _snapshot(self, session_id, workspace, *, recent):
        workspace, session = await self._verified_session(session_id, workspace)
        statuses = await self._request("GET", "/session/status", workspace)
        try:
            permissions = await self._request("GET", "/permission", workspace)
            permissions_available = True
        except OpenCodePermissionsUnavailable:
            if not recent:
                raise
            permissions = []
            permissions_available = False
        questions = await self._request("GET", "/question", workspace)
        if recent:
            messages, headers = await self._request("GET", f"/session/{session_id}/message", workspace,
                                                    query={"limit": 100}, include_headers=True)
            if isinstance(messages, list) and len(messages) > 100:
                raise ValueError("原端未遵守消息窗口，请核验连接版本")
            cursor = headers.get("x-next-cursor") or None
            truncated = bool(cursor) or isinstance(messages, list) and len(messages) == 100
        else:
            messages = await self._request("GET", f"/session/{session_id}/message", workspace)
            truncated = False
            cursor = None
        if (not isinstance(statuses, dict) or not isinstance(permissions, list) or not isinstance(questions, list)
                or not isinstance(messages, list)
                or any(not isinstance(item, dict) for item in permissions + questions + messages)):
            raise ValueError("原 OpenCode 状态暂不可核验")
        status = statuses.get(session_id, {"type": "idle"})
        if not isinstance(status, dict) or status.get("type") not in {"idle", "busy", "retry"}:
            raise ValueError("原会话运行状态暂不可核验")
        return {"session": session, "status": status["type"], "messages": messages, "messagesTruncated": truncated, "historyCursor": cursor,
                "permissionsAvailable": permissions_available,
                "permissions": [item for item in permissions if item.get("sessionID") == session_id],
                "questions": [item for item in questions if item.get("sessionID") == session_id]}

    async def changes(self, session_id, workspace):
        """Signal changes for this verified session without forwarding native event contents."""
        workspace, _ = await self._verified_session(session_id, workspace)
        kinds = {"session.status", "session.idle", "session.error", "message.updated", "message.removed",
                 "message.part.updated", "message.part.delta", "message.part.removed", "permission.asked",
                 "permission.replied", "question.asked", "question.replied", "question.rejected"}
        try:
            timeout = httpx.Timeout(15, read=None)
            async with self.client.stream("GET", "/event", params={"directory": str(workspace)}, timeout=timeout) as response:
                if not response.is_success or "text/event-stream" not in response.headers.get("content-type", ""):
                    raise ValueError("原端事件连接暂不可用")
                # A fresh snapshot after subscription closes the initial read/subscribe gap.
                yield "ready"
                data, size = [], 0
                async for line in response.aiter_lines():
                    size += len(line)
                    if size > 262144:
                        raise ValueError("原端事件过大，请回退读取")
                    if not line:
                        if data:
                            try:
                                event = json.loads("\n".join(data))
                            except (ValueError, TypeError):
                                event = None
                            if isinstance(event, dict) and event.get("type") in kinds and isinstance(event.get("properties"), dict):
                                props = event["properties"]
                                identities = [props.get("sessionID")]
                                identities.extend(child.get("sessionID") for key in ("part", "info")
                                                  if isinstance((child := props.get(key)), dict))
                                identities = [identity for identity in identities if identity is not None]
                                if identities and all(identity == session_id for identity in identities):
                                    yield None
                        data, size = [], 0
                    elif line.startswith("data:"):
                        data.append(line[5:].lstrip(" "))
        except httpx.HTTPError:
            raise ValueError("原端事件连接中断，请回退读取") from None

    async def _models(self, workspace):
        catalog = await self._request("GET", "/provider", workspace)
        if (not isinstance(catalog, dict) or not isinstance(catalog.get("all"), list)
                or not isinstance(catalog.get("connected"), list)
                or any(not isinstance(value, str) for value in catalog["connected"])):
            raise ValueError("原 OpenCode 模型目录暂不可核验")
        connected, results, seen = set(catalog["connected"]), [], set()
        for provider in catalog["all"]:
            if not isinstance(provider, dict) or not isinstance(provider.get("id"), str) or provider["id"] not in connected or not isinstance(provider.get("models"), dict):
                continue
            provider_id = provider["id"]
            if not re.fullmatch(r"[^\s/\x00-\x1f]+", provider_id):
                continue
            for model_id, model in provider["models"].items():
                key = provider_id + "/" + model_id if isinstance(model_id, str) else ""
                if (not isinstance(model, dict) or not isinstance(model_id, str) or not re.fullmatch(r"[^\s\x00-\x1f]+", model_id)
                        or len(key) > 200 or key in seen):
                    continue
                label = model.get("name")
                results.append({"id": key, "label": label[:200] if isinstance(label, str) and label else model_id})
                seen.add(key)
        return results

    async def models(self, session_id, workspace):
        workspace, _ = await self._verified_session(session_id, workspace)
        models = await self._models(workspace)
        return {"supported": bool(models), "models": models,
                "note": "仅显示原 OpenCode 当前已连接的模型服务；切换仅作用于下一轮。" if models else "原 OpenCode 暂无已连接的模型服务；仍可沿用原会话配置。"}

    async def _prepare_send(self, session_id, workspace, *, request_id, text, model, confirm):
        if (confirm is not True or not isinstance(request_id, str) or not 1 <= len(request_id) <= 200
                or not isinstance(text, str) or not text.strip() or len(text) > 16000):
            raise ValueError("请确认有效的原会话消息")
        current = await self.snapshot(session_id, workspace)
        if current["status"] != "idle" or current["permissions"] or current["questions"]:
            raise ValueError("原会话正在运行或等待处理；请先核验")
        latest = next((row.get("info") for row in reversed(current["messages"])
                       if isinstance(row.get("info"), dict) and row["info"].get("role") == "user"), None)
        if not latest or not isinstance(latest.get("agent"), str) or not latest["agent"]:
            raise ValueError("原会话 Agent 未确认，请在原工具核验")
        original_model = latest.get("model")
        if not model and (not isinstance(original_model, dict)
                          or not all(isinstance(original_model.get(key), str) for key in ("providerID", "modelID"))):
            raise ValueError("原会话模型未确认，请选择有效模型")
        selected = model or original_model["providerID"] + "/" + original_model["modelID"]
        if not isinstance(selected, str) or not re.fullmatch(r"[^\s/\x00-\x1f]+/[^\s\x00-\x1f]+", selected) or len(selected) > 200:
            raise ValueError("原会话模型未确认，请选择有效模型")
        if model and selected not in {item["id"] for item in await self._models(Path(workspace).resolve())}:
            raise ValueError("所选模型不在原 OpenCode 当前已连接的模型目录中，请刷新")
        provider, model_id = selected.split("/", 1)
        message_id = "msg_" + uuid5(NAMESPACE_URL, session_id + ":" + request_id).hex
        return message_id, {
            "messageID": message_id, "agent": latest["agent"], "model": {"providerID": provider, "modelID": model_id},
            "parts": [{"type": "text", "text": text}]}

    async def send(self, session_id, workspace, *, request_id, text, model="", confirm=False):
        try:
            message_id, body = await self._prepare_send(session_id, workspace, request_id=request_id,
                                                         text=text, model=model, confirm=confirm)
        except ValueError as error:
            raise OpenCodePreflightError(str(error)) from None
        await self._request("POST", f"/session/{session_id}/prompt_async", Path(workspace).resolve(), body)
        # Accepted is not completed; callers must persist request identity first.
        return {"status": "delivered", "sessionId": session_id, "messageId": message_id}

    async def respond_permission(self, session_id, workspace, permission_id, decision, *, review_token=None, confirm=False):
        try:
            if (confirm is not True or decision not in {"once", "reject"} or not isinstance(permission_id, str)
                    or not re.fullmatch(r"per_[A-Za-z0-9_-]{1,250}", permission_id)
                    or not isinstance(review_token, str) or not re.fullmatch(r"[a-f0-9]{64}", review_token)):
                raise ValueError("请明确确认本次审批")
            current = await self.snapshot(session_id, workspace)
            item = next((item for item in current["permissions"] if item.get("id") == permission_id), None)
            if not item or not isinstance(item.get("permission"), str):
                raise ValueError("当前会话没有此待处理审批")
            review = permission_review(item)
            if review["reviewToken"] != review_token:
                raise ValueError("审批内容已变化，请重新查看")
            if decision == "once" and not review["canApprove"]:
                raise ValueError("审批内容不完整，请到原应用核验")
        except ValueError as error:
            raise OpenCodePreflightError(str(error)) from None
        result = await self._request("POST", f"/permission/{permission_id}/reply", Path(workspace).resolve(), {"reply": decision})
        if result is not True:
            raise ValueError("审批结果未确认，请核验原会话，不要重复提交")
        return {"status": "delivered", "sessionId": session_id, "permissionId": permission_id}

    async def respond_question(self, session_id, workspace, question_id, answers, *, reject=False, review_token=None, confirm=False):
        try:
            if (confirm is not True or not isinstance(reject, bool) or not isinstance(question_id, str)
                    or not re.fullmatch(r"que_[A-Za-z0-9_-]{1,250}", question_id)
                    or not isinstance(review_token, str) or not re.fullmatch(r"[a-f0-9]{64}", review_token)):
                raise ValueError("请明确确认问题操作")
            current = await self.snapshot(session_id, workspace)
            matches = [item for item in current["questions"] if item.get("id") == question_id]
            if len(matches) != 1:
                raise ValueError("当前会话没有唯一的待处理问题")
            review = question_review(matches[0])
            if review["reviewToken"] != review_token:
                raise ValueError("问题内容已变化，请重新查看")
            if not review["canAnswer"]:
                raise ValueError("问题格式不受支持，请在原工具处理")
            validate_answers(review["questions"], answers, reject=reject)
        except ValueError as error:
            raise OpenCodePreflightError(str(error)) from None
        suffix, body = ("reject", {}) if reject else ("reply", {"answers": answers})
        result = await self._request("POST", f"/question/{question_id}/{suffix}", Path(workspace).resolve(), body)
        if result is not True:
            raise ValueError("问题结果未确认，请核验原会话，不要重复提交")
        return {"status": "delivered", "sessionId": session_id, "questionId": question_id}
