"""Native skill metadata and explicit turn inputs; never expand skill text ourselves."""
from pathlib import Path


async def read_skills(connection, workspace):
    result = await connection.request("skills/list", {"cwds": [str(workspace)], "forceReload": True})
    entries = [row for row in result.get("data", []) if Path(row.get("cwd", "")).resolve() == Path(workspace).resolve()]
    if len(entries) != 1:
        raise ValueError("未读取到所选工程的原生技能目录")
    skills = {}
    for row in entries[0].get("skills", []):
        name, path = row.get("name"), row.get("path")
        if not isinstance(name, str) or not name or not isinstance(path, str) or not Path(path).is_absolute():
            continue
        interface = row.get("interface") or {}
        skills[path] = {"id": path, "name": name, "label": interface.get("displayName") or name,
            "description": (interface.get("shortDescription") or row.get("shortDescription") or row.get("description") or "")[:1200],
            "scope": row.get("scope", "user"), "enabled": row.get("enabled") is True}
    return {"supported": True, "skills": sorted(skills.values(), key=lambda row: (row["scope"] != "repo", row["name"], row["id"])),
        "unavailable": len(entries[0].get("errors", [])),
        "note": "读取 Codex 原生目录；选中只用于下次发送，不修改全局配置。技能不增加工具权限，所需 MCP 仍须另行选择。"}


def selected_inputs(catalog, selected):
    if not isinstance(selected, list) or len(selected) > 8 or any(not isinstance(value, str) for value in selected) or len(set(selected)) != len(selected):
        raise ValueError("每轮最多选择8个不同的原生技能")
    available = {row["id"]: row for row in catalog["skills"] if row["enabled"]}
    if any(value not in available for value in selected):
        raise ValueError("所选原生技能已失效或被禁用，请重新选择；尚未发送需求")
    return [{"type": "skill", "name": available[value]["name"], "path": value} for value in selected]
