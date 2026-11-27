import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { useSearchComposition } from "./search-composition";

export const CONVERSATION_ACTIONS = [
  { id: "search", title: "搜索对话历史", keys: "⌘/Ctrl+F", words: "history search 查找" },
  { id: "outline", title: "定位某条提问", keys: "⌘/Ctrl+⇧O", words: "outline 目录 问题" },
  { id: "prompt-search", title: "搜索并复用历史需求", keys: "Ctrl+R", words: "recall prompt history 草稿 复用历史需求" },
  { id: "prompt-previous", title: "上一条提问（已加载）", keys: "Alt+↑", words: "prompt previous 问题 历史" },
  { id: "prompt-next", title: "下一条提问（已加载）", keys: "Alt+↓", words: "prompt next 问题 历史" },
  { id: "attention", title: "定位待处理事项", keys: "⌘/Ctrl+⇧Y", words: "approval question 待确认 审批" },
  { id: "progress", title: "查看最近执行计划与进度", keys: "/progress", words: "progress plan todo 计划 进度 清单" },
  { id: "model", title: "选择回复模型", keys: "⌘/Ctrl+⇧M", words: "model 强度 effort" },
  { id: "attach", title: "添加当前输入附件", keys: "⌘/Ctrl+⇧A · /attach", words: "attach upload 附件 图片" },
  { id: "native", title: "选择技能或原生命令", keys: "⌘/Ctrl+⇧P", words: "native skills slash commands 斜杠" },
  { id: "agent", title: "选择原生 Agent 角色", keys: "/agent · /agents", words: "agent agents role 角色" },
  { id: "compact", title: "整理上下文 · 打开确认", keys: "/compact", words: "compact context 压缩" },
  { id: "review", title: "代码审查 · 选择范围", keys: "/review", words: "review code 审核" },
  { id: "rewind", title: "文件检查点 · 预览与恢复", keys: "/rewind", words: "rewind undo checkpoint 文件 回退 恢复" },
  { id: "mcp", title: "选择本轮外接工具", keys: "/mcp", words: "mcp tools 工具连接" },
  { id: "mode", title: "查看规划与权限模式", keys: "⌘/Ctrl+⇧L · /plan", words: "plan permissions mode 只读 工程编辑" },
  { id: "usage", title: "查看最近已加载用量", keys: "/usage", words: "usage cost tokens context 用量 费用 上下文" },
  { id: "limits", title: "查看最近 CLI 额度快照", keys: "/limits", words: "limits quota rate 额度 限流" },
  { id: "handoff", title: "准备跨 Agent 上下文交接", keys: "/handoff", words: "handoff 接续 摘录" },
  { id: "export", title: "导出任务对话", keys: "", words: "export download markdown json 保存" },
  { id: "settings", title: "查看运行设置", keys: "⌘/Ctrl+,", words: "settings 工程 权限 模式" },
  { id: "files", title: "快速打开工程文件", keys: "⌘/Ctrl+P", words: "files open 编辑器" },
  { id: "project-search", title: "搜索工程内文本", keys: "⌘/Ctrl+⇧F", words: "project search 全文" },
  { id: "changes", title: "查看工程改动", keys: "⌘/Ctrl+⇧D", words: "diff changes 差异" },
  { id: "terminal", title: "打开工程终端", keys: "⌘/Ctrl+`", words: "terminal shell 命令行" },
  { id: "background", title: "查看本轮后台任务与命令", keys: "/background", words: "background tasks processes 子任务 后台 命令" },
  { id: "new-task", title: "新建独立任务", keys: "/new", words: "new task 新会话 待办" },
  { id: "switch", title: "切换到其他任务", keys: "⌘/Ctrl+K", words: "switch session 会话" },
  { id: "workspace", title: "打开分屏工作台", keys: "", words: "workspace split 多窗格 双窗 四宫格" },
  { id: "previous", title: "上一条任务", keys: "Ctrl+⇧↑（输入区外）", words: "previous session 上条" },
  { id: "next", title: "下一条任务", keys: "Ctrl+⇧↓（输入区外）", words: "next session 下条" },
  { id: "back", title: "返回上一个访问任务", keys: "Alt+←", words: "back history 后退 导航" },
  { id: "forward", title: "前进到下一个访问任务", keys: "Alt+→", words: "forward history 前进 导航" },
  { id: "input", title: "返回对话输入框", keys: "⌘/Ctrl+J", words: "input draft 草稿" },
  { id: "native-draft", title: "编辑原生 CLI 多行草稿", keys: "⌘⇧E", words: "native draft compose input 多行 输入 草稿" },
  { id: "copy-answer", title: "复制最近可见回复", keys: "", words: "复制回复 copy answer" },
  { id: "latest", title: "回到最新消息", keys: "", words: "latest bottom 底部" },
  { id: "return-reading", title: "返回阅读处", keys: "", words: "reading bookmark 返回位置 历史" },
  { id: "expand", title: "放大或还原对话", keys: "⌘/Ctrl+⇧Enter", words: "window maximize 窗口" },
  { id: "shortcuts", title: "查看全部快捷键", keys: "", words: "keyboard shortcuts 帮助" },
] as const;
export type ConversationActionId = typeof CONVERSATION_ACTIONS[number]["id"];
export type ConversationAction = Omit<typeof CONVERSATION_ACTIONS[number], "title" | "keys"> & { title: string; keys: string; available: boolean; reason?: string; acceptsNativeQuery?: boolean; nativeCommand?: string; nativeCommands?: readonly { text: string; title: string }[] };
type ActionMatch = ConversationAction & { nativeQuery?: string };
const actionKey = (action: ActionMatch) => action.nativeQuery === undefined ? action.id : `${action.id}:${action.nativeQuery}`;
const shortcutText = (text: string) => text.toLocaleLowerCase().replace(/command|cmd|meta/g, "⌘").replace(/control/g, "ctrl")
  .replace(/shift/g, "⇧").replace(/option|alt/g, "⌥").replace(/[+\s]/g, "");
export type ComposerActionRequest = {
  input: HTMLTextAreaElement; changeQuery: (query: string) => void;
  select: (id: ConversationActionId, nativeQuery?: string) => void; dismiss: () => void;
};

/** A local navigation menu, not an execution or approval surface. */
export function ConversationActions({ read, choose, close, scope, initialQuery = "", onQueryChange }: {
  read: () => ConversationAction[]; choose: (id: ConversationActionId, nativeQuery?: string) => boolean; close: () => void;
  scope?: RefObject<HTMLElement | null>; initialQuery?: string; onQueryChange?: (query: string) => void;
}) {
  const [actions, setActions] = useState(read), [query, setQuery] = useState(initialQuery), [selected, setSelected] = useState<string | null>(null), [note, setNote] = useState("");
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null), id = useId();
  const latestRead = useRef(read);
  useLayoutEffect(() => { latestRead.current = read; });
  useEffect(() => {
    const root = scope?.current;
    if (!root) return;
    // Observe controls only while the menu is open. Streaming text is not a capability change.
    const selector = 'button, textarea, select, details, [aria-label="执行模型"], [aria-label="本次回复模型"], [data-kb-project-editor], [data-kb-source-files]';
    let frame = 0;
    const refresh = () => {
      frame = 0;
      const next = latestRead.current();
      setActions(previous => previous.length === next.length && previous.every((item, i) =>
        item.id === next[i]?.id && item.available === next[i]?.available && item.reason === next[i]?.reason
        && item.title === next[i]?.title && item.keys === next[i]?.keys && item.nativeCommand === next[i]?.nativeCommand
        && item.acceptsNativeQuery === next[i]?.acceptsNativeQuery
        && item.nativeCommands?.length === next[i]?.nativeCommands?.length
        && (item.nativeCommands || []).every((command, j) => command.text === next[i]?.nativeCommands?.[j]?.text
          && command.title === next[i]?.nativeCommands?.[j]?.title)) ? previous : next);
    };
    const relevant = (node: Node) => node instanceof Element && (node.matches(selector) || !!node.querySelector(selector));
    const observer = new MutationObserver(records => {
      if (!records.some(record => {
        if (record.target instanceof Element && record.target.closest(".kb-conversation-actions")) return false;
        if (record.target instanceof Element && record.target.closest("[data-kb-native-command-picker]")) return true;
        return record.type === "attributes" || [...record.addedNodes, ...record.removedNodes].some(relevant);
      })) return;
      if (!frame) frame = requestAnimationFrame(refresh);
    });
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "open", "data-input-ready"] });
    refresh();
    return () => { observer.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [scope]);
  const ime = useImeKeyboardGuard();
  const search = useSearchComposition(query, value => {
    if (value !== query) { setQuery(value); onQueryChange?.(value); setSelected(null); setNote(""); }
  }, true);
  const matches = useMemo<ActionMatch[]>(() => {
    const exact = query.trim().toLocaleLowerCase();
    const shortcut = shortcutText(query);
    const terms = query.trim().replace(/^\//, "").toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const native = actions.find(action => action.id === "native");
    const agent = actions.find(action => action.id === "agent");
    const roleQuery = /^\/(?:agent|agents)\s+([\s\S]*)$/i.exec(query);
    if (roleQuery && agent?.acceptsNativeQuery === true) return [{ ...agent, nativeQuery: roleQuery[1]!.trim() }];
    // Index only commands offered by the current terminal. Choosing one still
    // goes through its existing preview; typed arbitrary commands are not sent.
    const commands: ActionMatch[] = (native?.nativeCommands || []).filter(command => !actions.some(action => action.nativeCommand === command.text))
      .map(command => ({ ...native!, title: command.title + " · 填入预览", keys: "", nativeCommand: command.text, nativeQuery: command.text }));
    const shared = [...actions, ...commands].filter(action => (!native?.nativeCommands || !exact.startsWith("/") || !!action.nativeCommand)
      && (terms.every(term => (action.title + " " + action.words + " " + (action.nativeCommand || "")).toLocaleLowerCase().includes(term))
        || !!shortcut && [action.keys.replaceAll("⌘/Ctrl", "⌘"), action.keys.replaceAll("⌘/Ctrl", "Ctrl")].some(keys => shortcutText(keys).includes(shortcut))))
      .sort((a, b) => Number(b.nativeCommand === exact) - Number(a.nativeCommand === exact) || Number(b.available) - Number(a.available));
    const nativeQuery = query.startsWith("/") ? query.slice(1) : "";
    return !shared.length && native?.available && native.acceptsNativeQuery !== false && nativeQuery.trim() ? [{ ...native, nativeQuery }] : shared;
  }, [actions, query]);
  const active = Math.max(0, matches.findIndex(action => actionKey(action) === selected));
  useLayoutEffect(() => { setSelected(matches[active] ? actionKey(matches[active]!) : null); }, [matches, active]);
  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => {
    const box = list.current, row = box?.querySelector<HTMLElement>(`[data-action-index="${active}"]`);
    if (!box || !row) return;
    const top = box.getBoundingClientRect().top + box.clientTop, bounds = row.getBoundingClientRect();
    if (bounds.top < top) box.scrollTop += bounds.top - top;
    else if (bounds.bottom > top + box.clientHeight) box.scrollTop += bounds.bottom - top - box.clientHeight;
  }, [active, query]);
  function select(action: ConversationAction & { nativeQuery?: string }) {
    // Refresh capability at the moment of use; a stream or settings load may have changed it.
    if (action.nativeQuery ? choose(action.id, action.nativeQuery) : choose(action.id)) return;
    setActions(read()); setNote("此操作当前未就绪，请核对连接或运行状态。");
  }
  function keyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || ime.isComposingKey(event)) return;
    event.stopPropagation();
    const plain = isPlainKey(event);
    const toggle = event.metaKey !== event.ctrlKey && !event.altKey && event.shiftKey
      && (event.key.toLowerCase() === "k" || event.metaKey && event.key.toLowerCase() === "p" && actions.some(action => action.nativeCommands));
    if (event.key === "Escape" && plain || toggle) {
      event.preventDefault(); if (!event.repeat) close();
    } else if (plain && event.target === input.current && matches.length
      && (["ArrowUp", "ArrowDown"].includes(event.key) || !query && ["Home", "End"].includes(event.key))) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? matches.length - 1
        : (active + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
      setSelected(actionKey(matches[next]!));
    } else if (event.target === input.current && event.key === "Enter") {
      event.preventDefault();
      if (plain && !event.repeat && matches[active]) select(matches[active]!);
    }
  }
  return <section {...ime.bind} className="kb-conversation-actions" aria-label="快捷操作面板" onKeyDown={keyDown}>
    <header><input ref={input} role="combobox" aria-label="查找对话操作" aria-expanded="true" aria-controls={id}
      aria-activedescendant={matches[active] ? `${id}-${active}` : undefined} autoComplete="off" placeholder="搜索操作，如：模型、/compact、/review…"
      value={search.value} maxLength={15999} {...search.bind} />
      <button type="button" onClick={() => { setActions(read()); setNote(""); }}>更新</button>
      <button type="button" onClick={close}>关闭操作面板</button></header>
    <div ref={list} id={id} role="listbox" aria-label="对话操作" className="kb-actions-list">
      {matches.map((action, i) => <button key={actionKey(action)} type="button" role="option" id={`${id}-${i}`} aria-selected={i === active}
        aria-disabled={!action.available} data-action-index={i} tabIndex={-1} onMouseDown={event => event.preventDefault()} onClick={() => select(action)}>
        <span><strong>{action.nativeQuery && !action.nativeCommand ? action.id === "agent" ? `查找原生角色：${action.nativeQuery}` : `查找原生技能/命令：/${action.nativeQuery}` : action.title}</strong>{!action.available && <small>{action.reason || "当前会话未提供此入口"}</small>}</span><kbd>{action.nativeQuery ? "Enter" : action.keys}</kbd>
      </button>)}
      {!matches.length && <p>没有匹配的操作</p>}
    </div>
    <footer>{note || "↑↓ 选择 · Enter 打开 · Esc 返回；不发送、不批准、不执行任务"}</footer>
  </section>;
}
