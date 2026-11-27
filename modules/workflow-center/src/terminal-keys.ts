export const TERMINAL_KEYS = [
  { id: "escape", label: "Esc", title: "退出当前 CLI 菜单 / 取消当前操作" },
  { id: "tab", label: "Tab", title: "补全 / 下一项" },
  { id: "backtab", label: "⇧Tab", title: "Shift+Tab · 上一项 / CLI 模式切换" },
  { id: "left", label: "←", title: "左方向键" },
  { id: "down", label: "↓", title: "下方向键" },
  { id: "up", label: "↑", title: "上方向键" },
  { id: "right", label: "→", title: "右方向键" },
  { id: "backspace", label: "退格", title: "删除输入中的前一个字符" },
  { id: "enter", label: "Enter", title: "回车 · 可能发送当前输入或确认 CLI 中的选项" },
  { id: "interrupt", label: "Ctrl+C", title: "中断当前操作 · 具体行为由 CLI 决定，不等同结束会话" },
] as const;

const letters = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z"] as const;
type Letter = typeof letters[number];
type NavigationKey = "home" | "end" | "insert" | "delete" | "pageup" | "pagedown";
type FunctionKey = `f${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12}`;
export type TerminalKey = typeof TERMINAL_KEYS[number]["id"] | NavigationKey | FunctionKey
  | `ctrl-${Letter}` | `alt-${Letter}` | "ctrl-space" | "ctrl-bracket" | "ctrl-backslash" | "ctrl-close-bracket" | "ctrl-caret" | "ctrl-underscore" | "alt-enter";
type KeyInfo = { id: TerminalKey; label: string; sequence: string; note?: string };

/** Traditional xterm keys only; enhanced keyboard protocols remain with the native CLI. */
export const TERMINAL_KEY_GROUPS: readonly { label: string; keys: readonly KeyInfo[] }[] = [
  { label: "Ctrl 组合键", keys: [
    ...letters.map((letter, index): KeyInfo => ({ id: `ctrl-${letter}`, label: "Ctrl+" + letter.toUpperCase(), sequence: String.fromCharCode(index + 1),
      note: letter === "d" ? "Ctrl+D 可能结束当前输入或退出 CLI。" : letter === "z" ? "Ctrl+Z 可能挂起进程；请先确认 CLI 支持恢复。" : undefined })),
    { id: "ctrl-space", label: "Ctrl+Space", sequence: "\0" },
    { id: "ctrl-bracket", label: "Ctrl+[", sequence: "\x1b" },
    { id: "ctrl-backslash", label: "Ctrl+\\", sequence: "\x1c", note: "Ctrl+\\ 可能终止当前进程。" },
    { id: "ctrl-close-bracket", label: "Ctrl+]", sequence: "\x1d" },
    { id: "ctrl-caret", label: "Ctrl+^", sequence: "\x1e" },
    { id: "ctrl-underscore", label: "Ctrl+_", sequence: "\x1f" },
  ] },
  { label: "Alt 组合键", keys: [
    ...letters.map((letter): KeyInfo => ({ id: `alt-${letter}`, label: "Alt+" + letter.toUpperCase(), sequence: "\x1b" + letter })),
    { id: "alt-enter", label: "Alt+Enter", sequence: "\x1b\r", note: "Alt+Enter 的换行或提交行为由 CLI 决定。" },
  ] },
  { label: "导航与编辑", keys: [
    { id: "home", label: "Home", sequence: "\x1b[H" }, { id: "end", label: "End", sequence: "\x1b[F" },
    { id: "insert", label: "Insert", sequence: "\x1b[2~" }, { id: "delete", label: "Delete", sequence: "\x1b[3~" },
    { id: "pageup", label: "PageUp", sequence: "\x1b[5~" }, { id: "pagedown", label: "PageDown", sequence: "\x1b[6~" },
  ] },
  { label: "功能键", keys: ["\x1bOP", "\x1bOQ", "\x1bOR", "\x1bOS", "\x1b[15~", "\x1b[17~", "\x1b[18~", "\x1b[19~", "\x1b[20~", "\x1b[21~", "\x1b[23~", "\x1b[24~"]
    .map((sequence, index): KeyInfo => ({ id: `f${index + 1}` as FunctionKey, label: `F${index + 1}`, sequence })) },
];
const extendedKeys = new Map(TERMINAL_KEY_GROUPS.flatMap(group => group.keys.map(key => [key.id, key] as const)));
export const terminalKeyInfo = (key: TerminalKey | "") => key ? extendedKeys.get(key) : undefined;

/** Verified in the actual CLIs: Ctrl+J edits a newline, unlike Enter/CR. */
export function terminalNewlineKey(tool?: string): TerminalKey | undefined {
  switch (tool) {
    case "codex": case "claude": case "hermes": case "opencode": return "ctrl-j";
    default: return undefined;
  }
}

/** Reserve explicit Mac navigation; Ctrl combinations continue to belong to the CLI/editor. */
export function terminalNavigationKey(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, files = false, content = false, changes = false) {
  return event.metaKey && !event.ctrlKey && !event.altKey
    && (event.key.toLowerCase() === "k" || !event.shiftKey && (event.key.toLowerCase() === "j" || files && event.key.toLowerCase() === "p")
      || event.shiftKey && (["m", "p", "enter"].includes(event.key.toLowerCase()) || content && event.key.toLowerCase() === "f" || changes && event.key.toLowerCase() === "d"));
}

/** Send key sequences, not bracketed paste; cursor mode belongs to the CLI. */
export function terminalKeySequence(key: TerminalKey, applicationCursor = false): string {
  const extended = extendedKeys.get(key);
  if (extended) return applicationCursor && (key === "home" || key === "end") ? extended.sequence.replace("[", "O") : extended.sequence;
  switch (key) {
    case "escape": return "\x1b";
    case "tab": return "\t";
    case "backtab": return "\x1b[Z";
    case "backspace": return "\x7f";
    case "enter": return "\r";
    case "interrupt": return "\x03";
    default: {
      const direction = ({ up: "A", down: "B", right: "C", left: "D" } as Partial<Record<TerminalKey, string>>)[key];
      return direction ? (applicationCursor ? "\x1bO" : "\x1b[") + direction : "";
    }
  }
}
