"""Search only board-owned, already persisted visible conversation records."""
from __future__ import annotations

import asyncio
import json
import re


class VisibleBlocks:
    def __init__(self):
        self.texts, self.tools, self.files, self.approvals, self.questions, self.summaries = {}, {}, {}, {}, {}, {}
        self.child_outputs = {}
        self.child_sizes = {}
        self.child_history_limited = False
        self.terminal, self.diff, self.notices = False, "", []

    def add(self, event):
        texts, tools, files, approvals, questions, summaries = self.texts, self.tools, self.files, self.approvals, self.questions, self.summaries
        d, item = event.data, event.data.get("itemId")
        kind = d.get("kind")
        if item and kind == "text-delta":
            texts.setdefault(item, []).append(d.get("delta", ""))
        elif item and kind == "text":
            texts[item] = [d.get("text", "")]
        elif isinstance(item, str) and item and kind == "summary-delta":
            index, delta = d.get("summaryIndex"), d.get("delta")
            previous = summaries.get(item, ({}, False))
            if (not self.terminal and not previous[1] and type(index) is int and 0 <= index <= 9007199254740991
                    and isinstance(delta, str) and delta):
                parts = previous[0]
                parts.setdefault(index, []).append(delta)
                summaries[item] = (parts, False)
        elif isinstance(item, str) and item and kind == "summary" and isinstance(d.get("parts"), list) and all(isinstance(part, str) for part in d["parts"]):
            summaries[item] = ({i: [part] for i, part in enumerate(d["parts"])}, True)
        elif item and kind == "tool":
            old = tools.get(item, ("工具", ""))
            tools[item] = (d.get("name") or "工具", d.get("output") or old[1])
            if isinstance(d.get("childOutput"), str):
                identity = d.get("childMessageId")
                identity = identity if isinstance(identity, str) and 0 < len(identity.encode("utf-16-le")) <= 256 else None
                replies = self.child_outputs.setdefault(item, {})
                encoded = d["childOutput"].encode("utf-16-le")
                text = encoded[-400000:].decode("utf-16-le", errors="ignore")
                size = self.child_sizes.get(item, 0) + len(text.encode("utf-16-le")) // 2 - len(replies.get(identity, "").encode("utf-16-le")) // 2
                replies[identity] = text
                self.child_history_limited |= identity is None or d.get("childOutputTruncated") is True or len(encoded) > 400000
                while len(replies) > 200 or size > 200000:
                    self.child_history_limited = True
                    size -= len(replies.pop(next(iter(replies))).encode("utf-16-le")) // 2
                self.child_sizes[item] = size
        elif item and kind == "tool-output":
            name, output = tools.get(item, ("命令", ""))
            tools[item] = (name, (output + d.get("delta", ""))[-16000:])
        elif item and kind == "file-change":
            files[item] = d.get("changes", [])
        elif kind == "approval" and d.get("approvalId"):
            approvals[d["approvalId"]] = d
        elif kind == "question" and d.get("questionId"):
            questions.setdefault(d["questionId"], d)
        elif kind == "question-resolved" and d.get("questionId") in questions:
            questions[d["questionId"]] = {**questions[d["questionId"]], "answers": d.get("answers", [])}
        elif kind == "diff":
            self.diff = d.get("diff", "")
        elif kind == "notice":
            self.notices.append(d.get("text", ""))
        if getattr(event, "type", "") in ("completed", "failed", "cancelled"):
            self.terminal = True

    def blocks(self, run):
        texts = {key: "".join(parts) for key, parts in self.texts.items()}
        tools, files, approvals, questions, summaries = self.tools, self.files, self.approvals, self.questions, self.summaries

        def changes_text(changes):
            return "\n".join("\n".join(str(c.get(k) or "") for k in ("path", "movePath", "diff")) for c in changes)

        yield "request", "上下文整理" if run["request"].get("operation") == "compact" else "你的需求", "整理会话上下文，不执行原任务需求。" if run["request"].get("operation") == "compact" else run["request"].get("text") or "\n\n".join(filter(None, [run.get("title"), run.get("description")]))
        for key, value in run.get("inputs", {}).items():
            yield "input:" + key, "运行中追加", value.get("text", "")
        if any(texts.values()):
            for key, text in texts.items():
                yield "text:" + key, "Agent 回复", text
        elif not run.get("nativeRecovery"):
            yield "answer", "Agent 回复", run.get("answer", "")
        if run.get("nativeRecovery"):
            # The saved recovery is authoritative; old streamed fragments remain
            # separate audit entries and must not hide the recovered full answer.
            yield "recovered-answer", "Agent 回复（已核验恢复）", run.get("answer", "")
        for key, (parts, _complete) in summaries.items():
            for index in sorted(parts):
                yield "summary:" + key, "过程摘要", "".join(parts[index])
        for key, (name, output) in tools.items():
            replies = self.child_outputs.get(key, {})
            legacy = replies.get(None, "")
            yield "tool:" + key, "工具 · " + name, "\n".join(part for part in [name, output, legacy if legacy != output else ""] if part)
            for identity, text in replies.items():
                if identity is not None:
                    yield "child:" + json.dumps([key, identity], ensure_ascii=False, separators=(",", ":")), "子任务回复 · " + name, text
        for key, changes in files.items():
            yield "file:" + key, "文件改动", changes_text(changes)
        for key, value in approvals.items():
            yield "approval:" + key, "工具确认", "\n".join(str(value.get(k) or "") for k in ("command", "cwd", "reason", "grantRoot", "details")) + "\n" + changes_text(value.get("changes", []))
        for key, value in questions.items():
            parts = []
            for prompt in value.get("questions", []):
                parts.extend([prompt.get("header", ""), prompt.get("question", "")])
                parts.extend(option.get("label", "") + " " + option.get("description", "") for option in prompt.get("options", []))
            parts.extend(answer for answers in value.get("answers", []) for answer in answers)
            yield "question:" + key, "澄清问题", "\n".join(parts)
        yield "diff", "本轮累计差异", self.diff
        for i, text in enumerate(self.notices):
            yield "notice:" + str(i), "执行说明", text
        yield "error", "执行错误", run.get("error", "")


def visible_blocks(run, events):
    blocks = VisibleBlocks()
    for event in events:
        blocks.add(event)
    yield from blocks.blocks(run)


async def read_visible_history(gateway, run):
    """Read persisted public projections only; cancellation must reach the reader."""
    if not run.get("gatewayTaskId") or not run["request"]["adapter"].endswith("-native"):
        return VisibleBlocks(), False
    if not gateway or not hasattr(gateway, "list_events"):
        return VisibleBlocks(), True

    async def read():
        blocks = VisibleBlocks()
        if hasattr(gateway, "list_events_page"):
            cursor = 0
            while True:
                events = await gateway.list_events_page(run["gatewayTaskId"], cursor, 64)
                for event in events:
                    if event.task_id != run["gatewayTaskId"] or event.sequence != cursor + 1:
                        raise ValueError("执行记录不连续")
                    cursor = event.sequence
                    blocks.add(event)
                if len(events) < 64:
                    break
        else:
            for event in await gateway.list_events(run["gatewayTaskId"]):
                blocks.add(event)
        return blocks
    try:
        return await asyncio.wait_for(read(), 2), False
    except Exception:
        return VisibleBlocks(), True


def matching_blocks(run, blocks, pattern):
    matched_summaries = set()
    for anchor, label, text in blocks.blocks(run):
        found = pattern.search(text)
        if not found or anchor in matched_summaries:
            continue
        if anchor.startswith("summary:"):
            matched_summaries.add(anchor)
        start, end = max(0, found.start() - 44), min(len(text), found.end() + 80)
        prefix = "…" if start else ""
        offset = len((prefix + text[start:found.start()]).encode("utf-16-le")) // 2
        yield {"runId": run["id"], "anchor": anchor, "label": label, "startedAt": run["startedAt"],
               "snippet": prefix + text[start:end] + ("…" if end < len(text) else ""),
               "matchStart": offset, "matchEnd": offset + len(text[found.start():found.end()].encode("utf-16-le")) // 2}


async def search_board_history(store, gateway, query, *, before=None, include_organized=False):
    page = store.history_page(before=before, include_organized=include_organized)
    pattern = re.compile(re.escape(query), re.IGNORECASE)
    events = await asyncio.gather(*(read_visible_history(gateway, run) for run in page["runs"]))
    matches, unavailable, limited, more = [], 0, 0, False
    for run, (blocks, missing) in zip(page["runs"], events):
        unavailable += int(missing)
        limited += int(blocks.child_history_limited)
        for match in matching_blocks(run, blocks, pattern):
            if len(matches) == 100:
                more = True
            else:
                matches.append({**match, "task": run["task"]})
    return {"matches": matches, "hasMore": more, "scannedRuns": len(page["runs"]),
            "totalRuns": page["totalRuns"], "unavailableRuns": unavailable,
            "limitedChildRuns": limited, "nextCursor": page["nextCursor"]}


async def search_history(store, gateway, task_id, query, *, limit=100, paged=False, before=None):
    pattern = re.compile(re.escape(query), re.IGNORECASE)
    page = store.run_page(task_id, before=before, limit=8 if paged else 50)
    total = page["totalRuns"]
    matches, unavailable, scanned, limited_children = [], 0, 0, 0

    while True:
        for start in range(0, len(page["runs"]), 8):
            batch = page["runs"][start:start + 8]
            event_pages = await asyncio.gather(*(read_visible_history(gateway, run) for run in batch))
            for run, (blocks, missing) in zip(batch, event_pages):
                scanned += 1
                unavailable += int(missing)
                limited_children += int(blocks.child_history_limited)
                for match in matching_blocks(run, blocks, pattern):
                    if len(matches) == limit:
                        return {"matches": matches, "hasMore": True, "scannedRuns": scanned, "totalRuns": total, "unavailableRuns": unavailable, "limitedChildRuns": limited_children}
                    matches.append(match)
        if paged:
            return {"matches": matches, "hasMore": False, "scannedRuns": scanned, "totalRuns": total,
                    "unavailableRuns": unavailable, "limitedChildRuns": limited_children, "nextCursor": page["nextCursor"]}
        if not page["nextCursor"]:
            break
        page = store.run_page(task_id, before=page["nextCursor"], limit=50, summary=False)
    return {"matches": matches, "hasMore": False, "scannedRuns": scanned, "totalRuns": total, "unavailableRuns": unavailable, "limitedChildRuns": limited_children}
