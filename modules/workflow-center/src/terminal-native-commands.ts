export interface TerminalNativeCommand { text: string; label: string; note: string }

const model: TerminalNativeCommand = { text: "/model", label: "模型与推理", note: "在 CLI 内查看或选择模型；可用模型和生效范围以原 CLI 为准。" };
const context: TerminalNativeCommand = { text: "/context", label: "上下文", note: "在 CLI 内查看上下文信息。" };
const status: TerminalNativeCommand = { text: "/status", label: "会话状态", note: "在 CLI 内查看当前会话配置与状态。" };
const permissions: TerminalNativeCommand = { text: "/permissions", label: "权限", note: "进入 CLI 的权限管理；看板不会替你选择或放宽权限。" };
const compact: TerminalNativeCommand = { text: "/compact", label: "整理上下文", note: "执行后可能调用模型并压缩当前上下文，请先确认原会话已空闲。" };
const mcp: TerminalNativeCommand = { text: "/mcp", label: "MCP 工具", note: "在 CLI 内查看或管理 MCP；是否可用由原 CLI 配置决定。" };
const help: TerminalNativeCommand = { text: "/help", label: "命令帮助", note: "查看当前 CLI 的命令帮助；版本和配置可能影响可用功能。" };
const all: TerminalNativeCommand = { text: "/", label: "全部命令与技能", note: "在原 CLI 的空白输入框填入 /，浏览并搜索当前版本实际提供的命令与技能；不会替你选择或执行。" };
const plan: TerminalNativeCommand = { text: "/plan", label: "规划模式", note: "进入原 CLI 的规划模式；不会改变看板托管任务的模式，后续执行以原 CLI 提示为准。" };
const review: TerminalNativeCommand = { text: "/review", label: "代码审查", note: "进入原 CLI 的代码审查入口；实际范围、模型调用及操作由原 CLI 处理，请先核对工程与当前输入。" };
const diff: TerminalNativeCommand = { text: "/diff", label: "查看工程差异", note: "在原 CLI 内查看工程改动，不是看板尚未保存的编辑草稿。" };
const config: TerminalNativeCommand = { text: "/config", label: "原生设置", note: "打开原 CLI 设置；修改可能影响后续会话，不会自动同步为看板托管任务的配置。" };

// Curated native TUI commands, not the managed-run custom command/skill catalog.
// Documented shortcuts, not runtime discovery. The native / menu remains the
// authority for version/account-specific and user-defined commands.
// Sources: developers.openai.com/codex/cli/slash-commands,
// code.claude.com/docs/en/commands, opencode.ai/docs/tui; Hermes commands.py.
const commands: Record<string, readonly TerminalNativeCommand[]> = {
  codex: [all, model, status, permissions, compact, mcp,
    { text: "/skills", label: "技能浏览", note: "在原 Codex 内浏览和选择技能；实际可用技能以当前 CLI、工程和配置为准。" },
    plan, review, diff,
    { text: "/ps", label: "后台终端", note: "在原 Codex 内查看后台终端及最近输出，不停止或接管进程。" },
    { text: "/init", label: "生成工程规则", note: "执行后可能调用模型并创建或修改工程中的 AGENTS.md，请先检查已有规则。" }, config],
  claude: [all, model, context, permissions, compact, mcp, help,
    { text: "/agents", label: "Agent 角色配置", note: "在原 Claude Code 查看角色配置入口；新版本显示配置提示，旧版本可能打开管理界面。不自动切换看板角色或创建子任务。" },
    { text: "/effort", label: "推理强度", note: "在 Claude Code 内选择推理强度；模型是否支持以及生效范围以原 CLI 为准。" },
    plan, review,
    { text: "/rewind", label: "回退文件与对话", note: "打开原 Claude Code 回退入口；后续确认可能恢复工程文件、回退对话或整理上下文，不是撤销看板草稿。" },
    { text: "/tasks", label: "后台任务", note: "在原 Claude Code 内查看当前会话的后台任务；不会由看板自动启动或停止任务。" },
    { text: "/usage", label: "原生用量", note: "在原 Claude Code 内查看用量、额度或费用；可见数据以当前模型服务和账户为准。" },
    { text: "/memory", label: "工程记忆与规则", note: "打开原 Claude Code 的记忆与规则入口；后续编辑可能修改 CLAUDE.md 等规则文件。" }, config, diff,
    { text: "/copy", label: "复制原生回复", note: "在原 Claude Code 内选择并复制回复或代码，使用原 CLI 提供的剪贴板能力。" }],
  qoder: [model, context, status, permissions, compact, mcp, help],
  hermes: [all, model, context, status,
    { text: "/reasoning", label: "推理设置", note: "在 Hermes 内查看或调整推理设置；生效范围以原 CLI 为准。" },
    { text: "/compress", label: "整理上下文", note: compact.note }, help],
  opencode: [all, { ...model, text: "/models" }, compact, help,
    { text: "/details", label: "工具过程详情", note: "在原 OpenCode 内切换工具执行详情的显示，不改变工具权限。" },
    { text: "/undo", label: "撤销原生轮次", note: "执行后会回退原 OpenCode 最近的消息及对应工程文件改动，需要 Git 工程；不是撤销看板输入草稿。" },
    { text: "/redo", label: "重做原生轮次", note: "执行后会恢复原 OpenCode 上次撤销的消息和工程文件改动，需要先有原 CLI 的撤销记录。" },
    { text: "/init", label: "生成工程规则", note: "执行后可能调用模型并创建或更新工程中的 AGENTS.md，请先检查已有规则。" },
    { text: "/themes", label: "原生终端主题", note: "在原 OpenCode 内选择终端主题，不改变 Desk 界面主题。" },
    { text: "/editor", label: "原生外部编辑器", note: "由原 OpenCode 按 EDITOR 设置打开外部编辑器；看板本地多行草稿仍可通过“编辑输入”使用。" },
    { text: "/export", label: "导出原生对话", note: "由原 OpenCode 导出当前对话到本地 Markdown，并可能打开配置的外部编辑器；不是公开分享。" }],
};

export function terminalNativeCommands(tool?: string): readonly TerminalNativeCommand[] {
  return tool && Object.hasOwn(commands, tool) ? commands[tool] || [] : [];
}

/** Complete only the draft's first token. Arguments and ordinary prose stay untouched. */
export function terminalDraftCommands(text: string, start: number, end: number, tool?: string) {
  if (start !== end || start < 1 || start > text.length || !/^\/[^\s/]*$/u.test(text.slice(0, start))) return;
  const query = text.slice(1, start).toLocaleLowerCase();
  const matches = terminalNativeCommands(tool).filter(command => command.text.slice(1).startsWith(query)
    || command.label.toLocaleLowerCase().includes(query));
  if (!matches.length) return;
  const boundary = text.search(/\s/u);
  return { end: boundary < 0 ? text.length : boundary, commands: matches };
}
