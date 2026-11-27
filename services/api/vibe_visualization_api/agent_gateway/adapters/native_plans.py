"""Visible native checklist snapshots, never inferred from model prose."""


def native_plan(source, items, explanation=None):
    if source not in {"codex", "opencode", "claude", "hermes", "qoder"} or not isinstance(items, list):
        return None
    steps = []
    for item in items:
        if not isinstance(item, dict):
            return None
        text = item.get("step" if source == "codex" else "content")
        status = item.get("status")
        status = "in_progress" if status == "inProgress" else status
        if not isinstance(text, str) or not text.strip() or not isinstance(status, str) or status not in {"pending", "in_progress", "completed", "cancelled"}:
            return None
        steps.append({"text": text, "status": status})
    return {"kind": "plan", "source": source, "steps": steps,
            "explanation": explanation if isinstance(explanation, str) else ""}
