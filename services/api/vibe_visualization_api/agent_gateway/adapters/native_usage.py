"""Normalize native usage and rate windows. Never expose raw provider metadata."""
from math import isfinite


def number(value):
    return value if type(value) in (int, float) and isfinite(value) and value >= 0 else None


def token(value):
    value = number(value)
    return int(value) if value is not None and int(value) == value else None


def total(*values):
    return sum(values) if all(value is not None for value in values) else None


def present(values):
    return {key: value for key, value in values.items() if value is not None}


def obj(value):
    return value if isinstance(value, dict) else {}


def codex_usage(usage):
    usage = obj(usage)
    cumulative = obj(usage.get("total"))
    return present({"source": "codex", "scope": "thread", **{
        name: token(cumulative.get(name)) for name in (
            "inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheWriteInputTokens", "reasoningOutputTokens")},
        "contextTokens": token(obj(usage.get("last")).get("totalTokens")),
        "contextWindow": token(usage.get("modelContextWindow")) or None})


def codex_rate_limits(snapshot, observed_at):
    """Project sparse account notifications, without billing or account metadata."""
    snapshot = obj(snapshot)
    windows = {}
    for key in ("primary", "secondary"):
        window = obj(snapshot.get(key))
        used = number(window.get("usedPercent"))
        if used is not None:
            windows[key] = present({"usedPercent": used,
                "windowDurationMins": token(window.get("windowDurationMins")),
                "resetsAt": token(window.get("resetsAt"))})
    if not windows:
        return None
    limit_id, name = snapshot.get("limitId"), snapshot.get("limitName")
    return {"source": "codex", "scope": "account",
        "id": limit_id.strip() if isinstance(limit_id, str) and limit_id.strip() else "codex",
        **({"name": name.strip()} if isinstance(name, str) and name.strip() else {}),
        "observedAt": observed_at, **windows}


def _claude_tokens(usage):
    usage = obj(usage)
    cached, written = token(usage.get("cache_read_input_tokens")), token(usage.get("cache_creation_input_tokens"))
    input_tokens = total(token(usage.get("input_tokens")), cached, written)
    output = token(usage.get("output_tokens"))
    return present({"inputTokens": input_tokens, "outputTokens": output, "totalTokens": total(input_tokens, output),
        "cachedInputTokens": cached, "cacheWriteInputTokens": written,
        "reasoningOutputTokens": token(obj(usage.get("output_tokens_details")).get("thinking_tokens"))})


def claude_usage(usage, *, latest=None, model_usage=None, model=None, cost=None, scope="turn"):
    # result.usage aggregates model calls; only the latest main assistant
    # request can describe the context, not that aggregate.
    windows = []
    model_usage = obj(model_usage)
    if model_usage:
        candidates = [row for name, row in model_usage.items()
            if isinstance(row, dict) and (name.removesuffix("[1m]") == model or row.get("canonicalModel") == model)]
        if not candidates and len(model_usage) == 1:
            candidates = [obj(next(iter(model_usage.values())))]
        windows = {token(row.get("contextWindow")) for row in candidates if token(row.get("contextWindow"))}
    return present({"source": "claude", "scope": scope, **_claude_tokens(usage),
        "contextTokens": _claude_tokens(latest or {}).get("totalTokens"),
        "contextWindow": next(iter(windows)) if len(windows) == 1 else None,
        "costUsd": number(cost), "costKind": "cli-estimate" if number(cost) is not None else None,
        "costScope": "thread" if number(cost) is not None else None})


class ClaudeRunUsage:
    """result.usage is prompt-local; result.total_cost_usd includes resumed history."""
    token_keys = ("inputTokens", "outputTokens", "totalTokens", "cachedInputTokens",
                  "cacheWriteInputTokens", "reasoningOutputTokens")

    def __init__(self):
        self.segments = {}
        self.cost = {}

    def _snapshot(self, latest, *, pending):
        if not self.segments:
            return latest
        rows = list(self.segments.values())
        return {**present({"source": "claude", "scope": "turn",
            **{key: total(*(row.get(key) for row in rows)) for key in self.token_keys},
            "contextTokens": latest.get("contextTokens"), "contextWindow": latest.get("contextWindow")}),
            **self.cost, "segments": rows, "pending": pending}

    def request(self, usage):
        return self._snapshot(claude_usage(usage, latest=usage, scope="request"), pending=True)

    def begin(self):
        # Do not label the preceding prompt's context as the new prompt's usage.
        return self._snapshot({"source": "claude", "scope": "request"}, pending=True)

    def finish(self, turn_id, status, usage, *, latest=None, model_usage=None, model=None, cost=None):
        row = claude_usage(usage, latest=latest, model_usage=model_usage, model=model, cost=cost)
        self.segments[turn_id] = {"id": turn_id, "status": status,
            **{key: row[key] for key in self.token_keys if key in row}}
        self.cost = {key: row[key] for key in ("costUsd", "costKind", "costScope") if key in row}
        return self._snapshot(row, pending=False)


def claude_result_usage(message):
    """New CLI result deltas include child usage; root usage alone omits it."""
    rows = list(obj(message.get("model_usage_since_last_result")).values())
    if not rows or not all(isinstance(row, dict) for row in rows):
        return message.get("usage") or {}
    fields = {"input_tokens": "inputTokens", "output_tokens": "outputTokens",
        "cache_read_input_tokens": "cacheReadInputTokens", "cache_creation_input_tokens": "cacheCreationInputTokens"}
    result = {name: total(*(token(row.get(source)) for row in rows)) for name, source in fields.items()}
    if any(value is None for value in result.values()):
        return message.get("usage") or {}
    thinking = total(*(token(row.get("thinkingTokens")) for row in rows))
    if thinking is not None:
        result["output_tokens_details"] = {"thinking_tokens": thinking}
    return result


def _opencode_tokens(info):
    usage = obj(info.get("tokens"))
    cache = obj(usage.get("cache"))
    cached, written = token(cache.get("read")), token(cache.get("write"))
    input_tokens = total(token(usage.get("input")), cached, written)
    reasoning = token(usage.get("reasoning"))
    output = total(token(usage.get("output")), reasoning)  # OpenCode subtracts reasoning from output.
    return present({"inputTokens": input_tokens, "outputTokens": output,
        "totalTokens": total(input_tokens, output), "cachedInputTokens": cached,
        "cacheWriteInputTokens": written, "reasoningOutputTokens": reasoning, "costUsd": number(info.get("cost"))})


def opencode_usage(messages):
    # Snapshot by assistant message ID, never sum repeated message.updated.
    rows = [_opencode_tokens(info) for info in messages.values()]
    latest = max(messages.values(), key=lambda info: info["time"]["completed"])
    values = {key: total(*(row.get(key) for row in rows)) for key in (
        "inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheWriteInputTokens", "reasoningOutputTokens", "costUsd")}
    return present({"source": "opencode", "scope": "turn", **values,
        "contextTokens": _opencode_tokens(latest).get("totalTokens"), "costKind": "cli-estimate" if values["costUsd"] is not None else None})
