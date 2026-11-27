import { useEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { terminalPasteNeedsPreview } from "./terminal-paste";

/** Clipboard APIs run only after a click/key. No background reads or automatic OSC writes. */
export function useTerminalClipboard({ owner, identity, terminal, shown, canInput, active, selected, stagePaste }: {
  owner: object; identity: string; terminal: () => Terminal | undefined; shown: () => boolean; canInput: () => boolean;
  active: boolean; selected: boolean; stagePaste: (text: string) => void;
}) {
  const [reading, setReading] = useState(false), [notice, setNotice] = useState("");
  const [requested, setRequested] = useState<string>();
  const read = useRef<{ timer: ReturnType<typeof setTimeout> }>(undefined);
  const latest = useRef({ terminal, shown, canInput, active, stagePaste, requested });
  latest.current = { terminal, shown, canInput, active, stagePaste, requested };
  const ime = useImeKeyboardGuard(identity);
  function cancelRead() { if (read.current) clearTimeout(read.current.timer); read.current = undefined; }
  useEffect(() => {
    setReading(false); setRequested(undefined); setNotice("");
    return () => cancelRead();
  }, [owner, identity]);
  useEffect(() => {
    if (!active) { cancelRead(); setReading(false); setRequested(undefined); }
  }, [active]);
  async function copy(text: string, request = false) {
    const origin = latest.current.terminal();
    const focusOrigin = document.activeElement;
    if (!origin || !latest.current.shown()) return;
    try {
      if (!navigator.clipboard?.writeText) throw Error("unavailable");
      await navigator.clipboard.writeText(text);
      if (origin !== latest.current.terminal() || !latest.current.shown()) return;
      setNotice("已复制到剪贴板。");
      if (request && latest.current.requested === text) {
        setRequested(undefined);
        if (document.activeElement === focusOrigin) origin.focus();
      }
    } catch {
      if (origin === latest.current.terminal() && latest.current.shown()) setNotice("复制失败，请选中文字后使用系统复制。");
    }
  }
  function copySelection() {
    const text = latest.current.terminal()?.getSelection();
    if (text) void copy(text);
  }
  async function pasteClipboard() {
    const current = latest.current, origin = current.terminal();
    const focusOrigin = document.activeElement;
    if (!origin || !current.shown() || !current.canInput() || read.current) return;
    if (!navigator.clipboard?.readText) { setNotice("浏览器不支持读取剪贴板，请在终端使用系统粘贴。"); return; }
    setReading(true); setNotice("");
    const ticket = { timer: setTimeout(() => {
      if (read.current !== ticket) return;
      read.current = undefined; setReading(false); setNotice("剪贴板读取超时，请使用系统粘贴；不会自动重试。");
    }, 15000) };
    read.current = ticket;
    try {
      const text = await navigator.clipboard.readText();
      if (read.current !== ticket || origin !== latest.current.terminal() || !latest.current.shown() || !latest.current.canInput()) return;
      if (document.activeElement !== focusOrigin) { setNotice("焦点已切换，未粘贴；请在目标终端重新操作。"); return; }
      if (!text) { setNotice("剪贴板没有文字；图片请直接粘贴或添加附件。"); return; }
      // Do not bypass the existing confirmation or silently truncate long input.
      if (terminalPasteNeedsPreview(text, origin.modes.bracketedPasteMode)) latest.current.stagePaste(text);
      else { origin.paste(text); origin.focus(); setNotice("已粘贴，尚未发送。"); }
    } catch {
      if (read.current === ticket && origin === latest.current.terminal() && latest.current.shown()) setNotice("剪贴板读取未获允许，请在终端使用系统粘贴。");
    } finally {
      if (read.current === ticket) { cancelRead(); setReading(false); }
    }
  }
  function dismiss() { setRequested(undefined); if (latest.current.shown()) latest.current.terminal()?.focus(); }
  const buttons = <>
    <button type="button" disabled={!selected} title="复制选中的终端文字 · ⌘C / Ctrl+Shift+C" onMouseDown={event => event.preventDefault()} onClick={copySelection}>复制所选</button>
    <button type="button" disabled={!active || reading} title="读取剪贴板文字；多行先确认，不自动追加回车" onClick={() => void pasteClipboard()}>{reading ? "读取剪贴板…" : "粘贴文字"}</button>
  </>;
  const feedback = <>
    {requested !== undefined && <div {...ime.bind} className="kb-terminal-confirm" role="group" aria-label="CLI复制确认" onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "Escape" && isPlainKey(event) && !ime.isComposingKey(event)) { event.preventDefault(); if (!event.repeat) dismiss(); }
    }}><span>CLI 请求复制 {requested.length} 个字符；确认后覆盖系统剪贴板。</span>
      <pre>{requested.slice(0, 1500)}{requested.length > 1500 ? "…" : ""}</pre>
      <button type="button" disabled={!active} onClick={() => void copy(requested, true)}>确认复制</button>
      <button type="button" onClick={dismiss}>取消复制</button>
    </div>}
    {notice && <small role="status">{notice}</small>}
  </>;
  return { buttons, feedback, copySelection, receive(text: string) {
    if (latest.current.active && latest.current.shown()) { setRequested(text); setNotice(""); }
  } };
}
