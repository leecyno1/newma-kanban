"""Paged, read-only export of saved board conversation projections."""
from __future__ import annotations

import asyncio

from .history import read_visible_history


async def export_history_page(store, gateway, task_id, *, before=None):
    page = store.run_page(task_id, before=before, limit=8)
    histories = await asyncio.gather(*(read_visible_history(gateway, run) for run in page["runs"]))
    runs = []
    for run, (history, missing) in zip(page["runs"], histories):
        warnings = []
        if missing:
            warnings.append("本轮工具过程不可读，仅保留已保存的需求与回复。")
        if history.child_history_limited:
            warnings.append("本轮子任务回复存在缺失身份或窗口截断。")
        if run["status"] in ("submitting", "queued", "running", "unconfirmed"):
            warnings.append("本轮尚未结束或结果待核验；导出不代表任务完成。")
        blocks = []
        for anchor, label, text in history.blocks(run):
            if anchor.startswith("input:"):
                receipt = run.get("inputs", {}).get(anchor.removeprefix("input:"), {})
                label += "（" + receipt.get("status", "未核验") + "）"
            if text:
                blocks.append({"anchor": anchor, "label": label, "text": text})
        runs.append({"id": run["id"], "startedAt": run["startedAt"], "completedAt": run.get("completedAt"),
                     "status": run["status"], "adapter": run["request"]["adapter"], "model": run["request"].get("model", ""),
                     "blocks": blocks,
                     "attachmentIds": run["request"].get("attachmentIds", []), "warnings": warnings})
    return {"taskId": task_id, "runs": runs, "nextCursor": page["nextCursor"], "totalRuns": page["totalRuns"]}
