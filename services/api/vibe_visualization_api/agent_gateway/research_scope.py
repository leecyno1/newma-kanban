from vibe_visualization_api.agent_gateway.models import AgentTaskCreate


PAGE_ONLY_POLICY = (
    "证据范围：仅当前页面。只分析本次提供的页面 Context、DOM/HTML、实际收到的截图、"
    "用户输入与动作回执；不得联网、调用取数 Skill 或读取其他文件补充行情、财务、资讯。"
    "历史回答仅用于理解明确引用的追问，不是本次事实证据。数据不足须说明缺口，"
    "需要外部证据时请用户开启补充研究。用户明确要求的已声明页面动作仍按既有授权和确认流程处理；"
    "不能为补齐分析擅自刷新或取数。动作后验收只解读新页面与回执，不再请求操作。"
)


def apply_research_scope(request: AgentTaskCreate) -> AgentTaskCreate:
    if request.research_scope != "page-only":
        return request
    context = dict(request.context)
    if isinstance(context.get("vibedesk"), dict):
        vibedesk = dict(context["vibedesk"])
        vibedesk.pop("research", None)
        vibedesk.pop("agentOnlyCapabilities", None)
        context["vibedesk"] = vibedesk
    return request.model_copy(update={"context": context, "memory_scope": "task"})
