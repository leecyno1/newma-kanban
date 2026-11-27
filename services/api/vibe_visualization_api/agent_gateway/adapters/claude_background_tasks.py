"""Public live-set projection; visibility does not grant task execution authority."""


def background_entries(message):
    entries = message.get("tasks")
    if not isinstance(entries, list) or len(entries) > 1000:
        return None
    seen = set()
    for entry in entries:
        if not isinstance(entry, dict):
            return None
        key, run = entry.get("task_id"), entry.get("run_id")
        if (not isinstance(key, str) or not key or len(key) > 512 or key in seen
                or run is not None and (not isinstance(run, str) or not run or len(run) > 512)):
            return None
        seen.add(key)
    return entries


def background_snapshot(message):
    entries = background_entries(message)
    if entries is None:
        return None  # Invalid is not an empty live set.
    rows = []
    for entry in entries:
        row = {"taskId": entry["task_id"], "name": "后台任务"}
        if entry.get("run_id"):
            row["runId"] = entry["run_id"]
        if isinstance(entry.get("description"), str) and entry["description"].strip():
            row["name"] = entry["description"].strip()[:240]
        if isinstance(entry.get("task_type"), str):
            row["taskType"] = entry["task_type"][:80]
        if entry.get("ambient") is True:
            row["ambient"] = True
        rows.append(row)
    return {"kind": "background-tasks", "source": "claude", "tasks": rows}
