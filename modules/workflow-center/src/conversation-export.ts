import type { BoardTask, ConversationExportRun, LocalMessage, LocalMessages, createLocalSessionClient } from "./local-session-client";

export interface ConversationExport {
  version: 1; exportedAt: string;
  task: { id: string; title: string; description: string; project: string; tool: string };
  notes: string[]; sourceMessages: LocalMessage[]; runs: ConversationExportRun[];
}
export type ExportProgress = { runs: number; totalRuns: number; messages: number };
const LIMIT = 20_000_000;
const NOTES = [
  "仅导出本次读取到的公开记录，不包含私有推理、模型配置、附件正文或未保存内容；文件可能含任务中的敏感信息，分享前请检查。",
  "原会话与看板轮次分区保存，可能有重复内容；消息和轮次各自按记录顺序，轮内按公开内容类型归并，不是原始事件时序。原端工具概览不是完整工具日志。",
  "看板增量工具输出最多保留末尾16,000字符；子任务回复每个工具最多200条、200,000个UTF-16单元，超出窗口或原端截断的内容无法恢复。",
  "这是逐页读取记录，不是同一时刻的事务快照；读取期间新开始的轮次和后续回复不保证纳入。模型字段是请求值，不是实际模型核验。",
];

/** Collect independently of the displayed/virtualized conversation. No model or write API is used. */
export async function collectConversationExport(client: ReturnType<typeof createLocalSessionClient>, task: BoardTask,
  includeSource: boolean, signal: AbortSignal, progress: (value: ExportProgress) => void): Promise<ConversationExport> {
  const scope = client.draftScope?.();
  const result: ConversationExport = { version: 1, exportedAt: new Date().toISOString(),
    task: { id: task.id, title: task.title, description: task.description, project: task.project, tool: task.tool },
    notes: [...NOTES], sourceMessages: [], runs: [] };
  let size = task.title.length + task.description.length, totalRuns = 0;
  const update = () => progress({ runs: result.runs.length, totalRuns, messages: result.sourceMessages.length });
  function check() {
    signal.throwIfAborted();
    if (client.draftScope?.() !== scope) throw new Error("连接已变化，请在当前连接重新导出");
  }
  function budget(value: unknown) {
    size += JSON.stringify(value).length;
    if (size > LIMIT) throw new Error("记录超过2,000万字符，本次不生成不完整文件；请分任务整理后导出。");
  }
  async function read<T>(load: (signal: AbortSignal) => Promise<T>): Promise<T> {
    check();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, abort: () => void = () => {};
    try {
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => { controller.abort(); reject(new DOMException("已取消", "AbortError")); };
        signal.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => { controller.abort(); reject(new Error("读取超时，请稍后重新导出")); }, 15_000);
      });
      const value = await Promise.race([load(controller.signal), cancelled]);
      check(); return value;
    } finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
  }

  let cursor: string | undefined;
  const seenCursors = new Set<string>(), seenRuns = new Set<string>();
  do {
    const page = await read(next => client.exportTaskHistory(task.id, next, cursor));
    if (page.taskId !== task.id || page.runs.some(run => seenRuns.has(run.id))) throw new Error("执行历史范围或分页已变化，请重新导出");
    for (const run of page.runs) { seenRuns.add(run.id); budget(run); }
    if (!cursor) totalRuns = page.totalRuns;
    result.runs.push(...page.runs); update();
    cursor = page.nextCursor || undefined;
    if (cursor && seenCursors.has(cursor)) throw new Error("执行历史位置没有推进，请重新导出");
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  // Pages are newest-first; records inside each page are also newest-first.
  result.runs.reverse();
  if (result.runs.length !== totalRuns) result.notes.push("读取期间轮次数量发生变化，文件仅包含本次实际读到的轮次。");

  const sourceSession = task.nativeSource?.sessionId || task.sessionId;
  if (includeSource && sourceSession) {
    const pages: LocalMessage[][] = [], ids = new Set<string>(), cursors = new Set<string>();
    let sourceId: string | undefined, before: string | undefined;
    const live = !task.nativeSource && task.tool === "opencode" && task.source === "session" && client.sourceLiveConfigured?.();
    try {
      do {
        let messages: LocalMessage[], nextCursor: string | null | undefined;
        if (live) {
          const page = before ? await read(next => client.sourceLiveHistory(task.id, before!, next))
            : await read(next => client.sourceLiveView(task.id, next));
          messages = page.messages;
          nextCursor = "historyCursor" in page ? page.historyCursor : "nextCursor" in page ? page.nextCursor : null;
          if ("messagesTruncated" in page && page.messagesTruncated && !nextCursor)
            result.notes.push("原端只提供最近记录，较早内容无法读取。");
          if ("status" in page && ["unverified", "retry"].includes(page.status)) result.notes.push("原端状态未核实，导出仅保留返回的公开记录。");
        } else {
          const page: LocalMessages = task.nativeSource
            ? await read(next => client.sourceHistory(task.id, next, before))
            : await read(next => client.messages(sourceSession, next, before));
          if (page.session.id !== sourceSession || before && (!sourceId || page.sourceId !== sourceId))
            throw new Error("原会话记录已变化，未继续拼接其他版本");
          sourceId = page.sourceId; messages = page.messages; nextCursor = page.nextCursor;
          if (page.historyNote && !result.notes.includes(page.historyNote)) result.notes.push(page.historyNote);
          if (page.resetNote || page.historyGap) throw new Error("原会话记录存在未确认区间");
          if (nextCursor && (!sourceId || messages.some(message => !message.id)))
            throw new Error("原会话缺少稳定分页标识");
        }
        const visible = messages.filter(message => ["user", "assistant"].includes(message.role) && (!message.id || !ids.has(message.id)))
          .map(message => ({ id: message.id, role: message.role, text: message.text, timestamp: message.timestamp,
            ...(message.truncated ? { truncated: true } : {}),
            ...(message.toolsTruncated ? { toolsTruncated: true } : {}),
            ...(message.tools?.length ? { tools: message.tools.map(({ id, name, status, path }) => ({ id, name, status, path })) } : {}) }));
        if (visible.some(message => message.truncated)) result.notes.push("原端部分长消息已截断。");
        visible.forEach(message => { if (message.id) ids.add(message.id); budget(message); });
        pages.push(visible); result.sourceMessages.push(...visible); update();
        if (nextCursor && cursors.has(nextCursor)) throw new Error("原会话历史位置没有推进");
        if (nextCursor) cursors.add(nextCursor);
        before = nextCursor || undefined;
      } while (before);
    } catch (error) {
      check();
      if (size > LIMIT) throw error;
      result.notes.push(`原会话${result.sourceMessages.length ? "仅部分读取" : "不可读"}：${error instanceof Error ? error.message : "读取失败"}。`);
    }
    result.sourceMessages = pages.reverse().flat();
  } else if (sourceSession) result.notes.push("本次未选择原会话，仅包含看板已保存的执行记录。");
  check();
  result.notes = [...new Set(result.notes)];
  return result;
}

function literal(text: string): string {
  let length = 3;
  for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const fence = "`".repeat(length);
  return `${fence}\n${text}\n${fence}`;
}

export function conversationExportBlob(data: ConversationExport, format: "markdown" | "json"): Blob {
  if (format === "json") return new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
  const parts = [`# ${data.task.title.replace(/[\r\n]/g, " ")}\n\n导出时间：${data.exportedAt}\n\n任务：${data.task.id}\n\n`,
    ...data.notes.map(note => `> ${note}\n\n`), `## 任务需求\n\n${data.task.description || "（无补充需求）"}\n\n`, "## 原会话公开记录\n\n"];
  if (!data.sourceMessages.length) parts.push("（未读取或无可用记录，详见上方说明）\n\n");
  for (const message of data.sourceMessages) {
    parts.push(`### ${message.role === "user" ? "你" : "Agent"}${message.timestamp ? " · " + message.timestamp : ""}\n\n${message.text}\n\n`);
    if (message.truncated) parts.push("> 本条正文已截断，仅包含读取到的片段。\n\n");
    if (message.tools?.length) parts.push("工具概览（不是完整日志）：\n\n" + literal(message.tools.map(tool => `${tool.name} · ${tool.status}${tool.path ? " · " + tool.path : ""}`).join("\n")) + "\n\n");
    if (message.toolsTruncated) parts.push("> 本条工具概览已截断。\n\n");
  }
  parts.push("## 看板执行记录\n\n");
  if (!data.runs.length) parts.push("（无已保存轮次）\n");
  for (const run of data.runs) {
    parts.push(`### ${run.startedAt} · ${run.adapter} · ${run.status}\n\n轮次：${run.id} · 请求模型：${run.model || "沿用原配置"}\n\n`);
    run.warnings.forEach(note => parts.push(`> ${note}\n\n`));
    if (run.attachmentIds.length) parts.push(`附件引用（不含正文）：${run.attachmentIds.join("、")}\n\n`);
    for (const block of run.blocks) parts.push(`#### ${block.label}\n\n${/^(tool|file|approval|diff|error)(:|$)/.test(block.anchor) ? literal(block.text) : block.text}\n\n`);
  }
  return new Blob(parts, { type: "text/markdown;charset=utf-8" });
}

export function conversationExportFilename(title: string, format: "markdown" | "json"): string {
  return `看板-${title.replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, "_").trim().slice(0, 80) || "任务对话"}.${format === "json" ? "json" : "md"}`;
}
