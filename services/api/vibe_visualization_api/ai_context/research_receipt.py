"""Provenance of Desk's supplemental projection, not model-generated claims."""

from typing import Any


def _mapping(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def _rows(value: object) -> list:
    return value if isinstance(value, list) else []


def _text(value: object, limit: int = 240) -> str | None:
    return value.strip()[:limit] or None if isinstance(value, str) else None


def dataset_receipt(capability: str, data: dict) -> dict[str, Any]:
    sources: list[dict] = []
    gaps: list[dict] = []

    def source(name: object, as_of: object = None) -> None:
        name = _text(name, 160)
        if name:
            item = {"name": name, "asOf": _text(as_of, 80)}
            if item not in sources:
                sources.append(item)

    def gap(message: object, location: str, reason: str = "source_limitation") -> None:
        message = _text(message)
        if message:
            item = {"capability": capability, "reason": reason, "location": location, "message": message}
            if item not in gaps:
                gaps.append(item)

    source(data.get("source"), data.get("asOf"))
    for item in _rows(data.get("evidenceLedger")) + _rows(data.get("items")):
        item = _mapping(item)
        source(item.get("source"), item.get("asOf") or item.get("date"))
    workflow = _mapping(data.get("workflow"))
    for index, block in enumerate(_rows(workflow.get("blocks"))):
        block = _mapping(block)
        for name in _rows(block.get("sources")):
            source(name, block.get("asOf"))
        for key in ("gaps", "warnings"):
            for message in _rows(block.get(key)):
                gap(message, f"workflow.blocks[{index}].{key}")
    for name in _rows(data.get("sources")):
        if not any(item["name"] == name for item in sources):
            source(name)  # generatedAt is collection time, not a financial reporting date.
    for message in _rows(data.get("gaps")):
        gap(message, "gaps")
    for name in _rows(data.get("gapSections")):
        gap(f"未覆盖维度：{name}", "gapSections", "missing_section")
    for key in ("limitations", "warnings"):
        for message in _rows(_mapping(workflow.get("dataQuality")).get(key)):
            gap(message, f"workflow.dataQuality.{key}")
    for index, item in enumerate(_rows(workflow.get("sourceStatus"))):
        item = _mapping(item)
        source(item.get("source"), item.get("asOf"))
        if item.get("status") in {"failed", "unavailable", "missing", "partial", "stale"}:
            gap(f"来源状态待核验：{_text(item.get('title')) or _text(item.get('id')) or '未命名来源'}（{item['status']}）",
                f"workflow.sourceStatus[{index}]", "source_status")
    for key in ("missingBlocks", "failedSources", "fallbackSources"):
        if _rows(_mapping(workflow.get("diagnostics")).get(key)):
            gap(f"来源诊断包含 {key}，覆盖范围仍须核验", f"workflow.diagnostics.{key}", "source_status")
    if _rows(data.get("errors")):
        gap("部分同业对象查询失败，不能据剩余样本代表完整比较范围", "errors", "partial_result")

    if capability == "market.ohlcv":
        has_data = bool(data.get("barCount")) and data.get("lastClose") is not None
    elif capability == "research.equity-snapshot":
        has_data = bool(_rows(data.get("evidenceLedger")) or _rows(data.get("analytics")) or _rows(data.get("coveredSections")))
    elif capability == "research.equity-comparison":
        has_data = any(_mapping(row).get("metrics") for row in _rows(data.get("rows")))
    else:
        has_data = any(_mapping(row).get("title") for row in _rows(data.get("items")))
    if not has_data:
        gap("当前返回没有可用记录，不代表该对象不存在相关信息", "data", "empty_result")
    if not sources:
        gap("补充结果未提供可追溯来源", "sources", "source_unknown")
    if not sources or any(item["asOf"] is None for item in sources):
        gap("部分来源未提供数据日期，不能用取数时间替代", "asOf", "date_unknown")
    return {"capability": capability, "status": "empty" if not has_data else "partial" if gaps else "received",
            "sources": sources[:12], "sourcesTruncated": len(sources) > 12, "gaps": gaps}


GAP_MESSAGES = {
    "temporarily_unavailable": "补充接口暂不可用；未取得该项证据",
    "subject_identity_unconfirmed": "市场或证券身份不匹配/缺失，已排除补充快照",
    "trimmed_for_size": "补充内容因输入长度限制被裁剪，不是完整明细",
}


def research_receipt(scope: str | None, research: object) -> dict[str, Any]:
    data = _mapping(research)
    if scope == "page-only":
        return {"version": 1, "status": "not-requested", "collectedAt": None, "subject": None,
                "datasets": [], "gaps": [], "gapsTruncated": False}
    if not data:
        return {"version": 1, "status": "unavailable", "collectedAt": None, "subject": None,
                "datasets": [], "gaps": [{"capability": "research.context", "reason": "not_collected",
                "location": "request", "message": "未取得补充回执：可能缺少可识别证券对象或尚未接入此补充服务；仅凭开启选项不能确认已取数"}], "gapsTruncated": False}
    datasets = [dataset_receipt(key, _mapping(value)) for key, value in _mapping(data.get("evidence")).items()]
    gaps: list[dict] = []
    for raw in _rows(data.get("gaps")) + [gap for dataset in datasets for gap in dataset["gaps"]]:
        raw = _mapping(raw)
        reason = _text(raw.get("reason"), 80) or "unknown"
        item = {"capability": _text(raw.get("capability"), 80) or "research.context", "reason": reason,
                "location": _text(raw.get("location"), 160) or "request",
                "message": _text(raw.get("message")) or GAP_MESSAGES.get(reason, "补充证据存在未确认缺口")}
        if item not in gaps:
            gaps.append(item)
    usable = any(dataset["status"] != "empty" for dataset in datasets)
    return {"version": 1, "status": "partial" if usable and gaps else "available" if usable else "unavailable",
            "collectedAt": _text(data.get("asOf"), 80), "subject": data.get("subject"),
            "datasets": [{key: value for key, value in dataset.items() if key != "gaps"} for dataset in datasets],
            "gaps": gaps[:40], "gapsTruncated": len(gaps) > 40}
