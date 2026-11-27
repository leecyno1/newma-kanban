import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ToolTextOutput } from "./ToolTextOutput";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import type { BackgroundTerminal, BackgroundTerminalOutput, BoardRun, createLocalSessionClient } from "./local-session-client";

export function BackgroundCommandOutput({ run, row, client, active }: {
  run: BoardRun; row: BackgroundTerminal & { pageCursor?: string };
  client: ReturnType<typeof createLocalSessionClient>; active: boolean;
}) {
  const [opened, setOpened] = useState(false), [reading, setReading] = useState(false);
  const [snapshot, setSnapshot] = useState<BackgroundTerminalOutput>(), [note, setNote] = useState("");
  const [following, setFollowing] = useState(false), [pending, setPending] = useState<BackgroundTerminalOutput>();
  const root = useRef<HTMLDivElement>(null), output = useRef<HTMLPreElement>(null), atTail = useRef(true);
  const searching = useRef(false);
  const latest = useRef<BackgroundTerminalOutput | undefined>(undefined), readRef = useRef<(automatic?: boolean) => Promise<void>>(async () => {});
  const followingRef = useRef(false); followingRef.current = following;
  const trigger = useRef<HTMLButtonElement>(null), ime = useImeKeyboardGuard(run.id);
  const flight = useRef<{ controller: AbortController; timer?: ReturnType<typeof setTimeout> } | undefined>(undefined);
  function discard() {
    if (flight.current) { clearTimeout(flight.current.timer); flight.current.controller.abort(); flight.current = undefined; }
  }
  useEffect(() => {
    setReading(false); setFollowing(false);
    return discard;
  }, [active, client, run.id, run.taskId, row.itemId, row.processId, row.pageCursor]);
  function selectedOutput() {
    const selection = output.current?.ownerDocument.getSelection();
    if (!output.current || !selection || selection.isCollapsed) return false;
    for (let index = 0; index < selection.rangeCount; index++)
      if (selection.getRangeAt(index).intersectsNode(output.current)) return true;
    return false;
  }
  function visible() { return !document.hidden && !!root.current && !root.current.closest("[hidden], details:not([open])"); }
  function pause() { setFollowing(false); discard(); setReading(false); }
  function reveal() { atTail.current = true; setSnapshot(latest.current); setPending(undefined); }
  useLayoutEffect(() => {
    if (opened && output.current && atTail.current && !searching.current && !selectedOutput())
      output.current.scrollTop = Math.max(0, output.current.scrollHeight - output.current.clientHeight);
  }, [snapshot, opened]);
  useEffect(() => {
    if (!opened) return;
    const selection = () => { if (selectedOutput()) atTail.current = false; };
    document.addEventListener("selectionchange", selection);
    return () => document.removeEventListener("selectionchange", selection);
  }, [opened]);
  useEffect(() => {
    if (!opened || !active || !following) return;
    const wake = (event: Event) => {
      if (event.type === "toggle" && (!(event.target instanceof HTMLDetailsElement) || !event.target.contains(root.current))) return;
      if (visible()) void readRef.current(true);
      else { discard(); setReading(false); }
    };
    const timer = setInterval(() => { if (visible()) void readRef.current(true); }, 2000);
    document.addEventListener("visibilitychange", wake); document.addEventListener("toggle", wake, true);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", wake); document.removeEventListener("toggle", wake, true); };
  }, [opened, active, following]);

  async function read(automatic = false) {
    if (!active || flight.current || automatic && !visible()) return;
    const job = { controller: new AbortController(), timer: undefined as ReturnType<typeof setTimeout> | undefined };
    flight.current = job; setReading(true); setNote("");
    job.timer = setTimeout(() => {
      if (flight.current !== job) return;
      discard(); setReading(false); setFollowing(false);
      setNote("输出读取超时，请手动刷新；未发送或执行命令。" + (automatic || followingRef.current ? "跟随已暂停。" : ""));
    }, 15000);
    try {
      const result = await client.backgroundTerminalOutput(run.taskId, run.id, row.itemId, row.processId, row.pageCursor, job.controller.signal);
      if (flight.current === job && (latest.current?.text !== result.text || latest.current?.truncated !== result.truncated)) {
        latest.current = result;
        if (output.current && (!atTail.current || searching.current || selectedOutput())) { atTail.current = false; setPending(result); }
        else { setSnapshot(result); setPending(undefined); }
      }
    } catch (error) {
      if (flight.current === job) {
        setFollowing(false);
        setNote((error instanceof Error ? error.message : "输出暂不可读，请手动刷新。") + (automatic || followingRef.current ? "；跟随已暂停，请手动重试。" : ""));
      }
    } finally {
      if (flight.current === job) { discard(); setReading(false); }
    }
  }
  readRef.current = read;
  return <div ref={root} className="kb-background-output" {...ime.bind} onKeyDown={event => {
    if (!opened || event.defaultPrevented || event.key !== "Escape" || !isPlainKey(event) || ime.isComposingKey(event)) return;
    event.preventDefault(); event.stopPropagation();
    if (!event.repeat) { setOpened(false); pause(); trigger.current?.focus({ preventScroll: true }); }
  }}>
    <div className="kb-background-toolbar"><button ref={trigger} type="button" aria-label={`${opened ? "收起" : "查看"}后台输出：${row.command}`} aria-expanded={opened} onClick={() => {
      setOpened(!opened);
      if (opened) pause();
      else if (!snapshot) void read();
    }}>{opened ? "收起输出" : "查看输出"}</button>
      {opened && active && <button type="button" disabled={reading} onClick={() => void read()}>刷新输出</button>}
      {opened && active && <button type="button" aria-pressed={following} title="每2秒读取本连接输出；隐藏时暂停，失败后等你重试，不执行命令" onClick={() => {
        if (following) pause(); else { setFollowing(true); void read(true); }
      }}>{following ? "暂停跟随" : "跟随输出"}</button>}
      {opened && pending && <button type="button" onClick={reveal}>显示新输出</button>}
    </div>
    {opened && <div className="kb-tool-details">
      <small>本连接收到的输出快照，不是完整日志。{snapshot?.truncated && "已截断，仅保留最近48000字符。"}</small>
      {(following || reading) && <small role="status">{following ? "正在跟随可见输出 · 每2秒读取" : "正在读取输出…"}</small>}
      {note && <small role="status">{note}</small>}
      {!active && !snapshot && <small>此命令尚未读取过输出，当前无法补读；没有保存可展示的日志。</small>}
      {snapshot?.text === null && <small>本连接尚未收到此命令的输出，或记录已被回收；不代表命令没有输出。</small>}
      {snapshot?.text === "" && <small>本次记录的输出为空。</small>}
      {snapshot?.text && <ToolTextOutput text={snapshot.text} label="后台输出" outputLabel="后台命令输出" outputRef={output}
        quoteContext={"后台命令输出快照\n" + JSON.stringify({ 任务: run.taskId, 轮次: run.id, 调用: row.itemId, 进程: row.processId,
          命令: row.command, 工作目录: row.cwd, 输出范围: snapshot.truncated ? "仅最近48000字符，不是完整日志" : "本连接已收到的快照，不是完整日志" })}
        onSearchChange={value => { searching.current = value; if (value) { atTail.current = false; pause(); } }} onScroll={event => {
        const box = event.currentTarget;
        atTail.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24 && !searching.current && !selectedOutput();
        if (atTail.current && pending) reveal();
      }} />}
    </div>}
  </div>;
}
