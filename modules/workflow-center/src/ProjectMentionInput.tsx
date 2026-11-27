import { useEffect, useId, useLayoutEffect, useRef, useState, type TextareaHTMLAttributes, type KeyboardEvent } from "react";
import type { ProjectFilePreview, createLocalSessionClient } from "./local-session-client";
import { insertProjectMention, projectMention } from "./project-mention";
import { isSendShortcut, type SendMode } from "./send-shortcut";
import { useComposerSizing } from "./composer-sizing";
import { useComposerPosition, type ComposerPositionScope } from "./composer-position";
import { isPlainKey } from "./conversation-keyboard";
import { ComposerExpandButton, useComposerExpansion } from "./ComposerExpansion";

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange" | "onKeyDown"> & {
  value: string; onValueChange: (value: string) => void; submit: () => void;
  project?: { taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient> };
  canMention: boolean; add: (preview: ProjectFilePreview) => Promise<boolean>;
  onPendingChange: (pending: boolean) => void;
  recallKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  sendMode?: SendMode;
  positionScope?: ComposerPositionScope;
};

export function ProjectMentionInput({ value, onValueChange, submit, project, canMention, add, onPendingChange, recallKeyDown, sendMode = "mod-enter", positionScope, ...props }: Props) {
  const input = useRef<HTMLTextAreaElement>(null);
  const expansion = useComposerExpansion(input, JSON.stringify([project?.taskId, project?.targetId, positionScope?.key]));
  useComposerSizing(input, value, undefined, !expansion.expanded);
  useComposerPosition(input, positionScope);
  const list = useRef<HTMLDivElement>(null);
  const operation = useRef<{ controller: AbortController; phase: "preview" | "snapshot" } | undefined>(undefined);
  const startSearch = useRef<(() => void) | undefined>(undefined);
  const choice = useRef<{ key: string; text: string; start: number; end: number } | undefined>(undefined);
  const [waiting, setWaiting] = useState(false);
  function cancelChoice() { choice.current = undefined; setWaiting(false); }
  const caret = useRef<{ text: string; cursor: number } | undefined>(undefined);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState("");
  const [result, setResult] = useState<{ key: string; files: string[]; more: boolean; error: string }>();
  const [index, setIndex] = useState(0);
  const [selecting, setSelecting] = useState(false);
  const [reading, setReading] = useState(false), [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const id = useId();
  const mention = focused && !composing && project && canMention && !props.disabled ? projectMention(value, selection.start, selection.end) : undefined;
  const key = mention ? JSON.stringify([project!.taskId, project!.targetId, mention.start, mention.query]) : "";
  const open = !!key && key !== dismissed;
  const files = open && result?.key === key ? result.files : [];
  const latest = useRef({ value, onValueChange, canMention, onPendingChange });
  latest.current = { value, onValueChange, canMention, onPendingChange };

  useEffect(() => {
    cancelChoice();
    if (!open || !project || !mention) return;
    const controller = new AbortController(); setIndex(0); setError("");
    let started = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      if (started || controller.signal.aborted) return;
      started = true; clearTimeout(timer);
      setResult(undefined);
      deadline = setTimeout(() => {
        controller.abort(); setResult({ key, files: [], more: false, error: "文件查找超时，可手动重试。" });
      }, 15000);
      void project.client.projectFiles(project.taskId, project.targetId, mention.query, controller.signal).then(data => {
        if (!controller.signal.aborted) setResult({ key, files: data.files, more: data.hasMore, error: "" });
      }).catch(e => {
        if (!controller.signal.aborted) setResult({ key, files: [], more: false, error: e instanceof Error ? e.message : "文件列表暂不可读" });
      }).finally(() => clearTimeout(deadline));
    };
    const timer = setTimeout(start, 160);
    startSearch.current = start;
    return () => {
      clearTimeout(timer); clearTimeout(deadline); controller.abort();
      if (startSearch.current === start) startSearch.current = undefined;
      if (choice.current?.key === key) choice.current = undefined;
    };
  }, [open, key, project?.client, refresh]);
  useEffect(() => {
    setSelecting(false); setReading(false); setError("");
    return () => {
      if (operation.current) { operation.current.controller.abort(); operation.current = undefined; latest.current.onPendingChange(false); }
    };
  }, [project?.taskId, project?.targetId, project?.client]);
  useEffect(() => {
    const container = list.current;
    if (!container || !open || document.activeElement !== input.current) return;
    const option = container.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!option) return;
    const top = container.getBoundingClientRect().top + container.clientTop;
    const bounds = option.getBoundingClientRect(), bottom = top + container.clientHeight;
    // scrollIntoView also moves the outer conversation; only scroll this list.
    if (bounds.top < top) container.scrollTop += bounds.top - top;
    else if (bounds.bottom > bottom) container.scrollTop += bounds.bottom - bottom;
  }, [index, result, open]);
  useLayoutEffect(() => {
    if (!caret.current || caret.current.text !== value) return;
    input.current?.setSelectionRange(caret.current.cursor, caret.current.cursor);
    caret.current = undefined;
  }, [value]);

  function track(element: HTMLTextAreaElement) {
    if (choice.current && (element.selectionStart !== choice.current.start || element.selectionEnd !== choice.current.end)) cancelChoice();
    setSelection(old => old.start === element.selectionStart && old.end === element.selectionEnd ? old
      : { start: element.selectionStart, end: element.selectionEnd });
  }
  function close() {
    cancelChoice();
    const current = operation.current;
    if (current?.phase === "preview") {
      operation.current = undefined; current.controller.abort(); setSelecting(false); setReading(false); latest.current.onPendingChange(false);
    }
    setDismissed(key);
  }
  async function choose(path: string) {
    if (!mention || !project || !canMention || selecting || operation.current) return;
    cancelChoice();
    const current = { controller: new AbortController(), phase: "preview" as "preview" | "snapshot" };
    const { controller } = current; operation.current = current;
    const before = value, originalKey = key;
    setSelecting(true); setReading(true); setError(""); onPendingChange(true);
    try {
      let rejectRead!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        rejectRead = () => reject(controller.signal.reason); controller.signal.addEventListener("abort", rejectRead, { once: true });
      });
      const deadline = setTimeout(() => controller.abort(new Error("读取文件超时，草稿已保留；可重新选择。")), 15000);
      let preview: ProjectFilePreview;
      try {
        preview = await Promise.race([project.client.previewProjectFile(project.taskId, project.targetId, path, controller.signal), aborted]);
      } finally { clearTimeout(deadline); controller.signal.removeEventListener("abort", rejectRead); }
      if (controller.signal.aborted || !latest.current.canMention) return;
      current.phase = "snapshot"; setReading(false);
      const added = await add(preview);
      if (controller.signal.aborted || !added) return;
      // The attachment is kept, but late responses must never overwrite newer typing/caret movement.
      if (latest.current.value === before && input.current?.selectionStart === selection.start && input.current.selectionEnd === selection.end) {
        const inserted = insertProjectMention(before, mention, path);
        if (!props.maxLength || inserted.text.length <= props.maxLength) {
          caret.current = inserted;
          setSelection({ start: inserted.cursor, end: inserted.cursor });
          latest.current.onValueChange(inserted.text);
        }
      }
      setDismissed(originalKey);
    } catch (e) {
      if (operation.current === current) setError(e instanceof Error ? e.message : "文件加入失败，请重试");
    } finally {
      if (operation.current === current) { operation.current = undefined; latest.current.onPendingChange(false); setSelecting(false); setReading(false); }
    }
  }

  useLayoutEffect(() => {
    const pending = choice.current, element = input.current;
    if (!pending || result?.key !== pending.key) return;
    cancelChoice();
    if (open && key === pending.key && !result.error && result.files[0] && !document.hidden && !composing
      && document.activeElement === element && element?.value === pending.text
      && element.selectionStart === pending.start && element.selectionEnd === pending.end) void choose(result.files[0]);
  }, [result, open, key, waiting]);

  return <div className="kb-mention-input kb-compose-input">
    <ComposerExpandButton {...expansion} disabled={props.disabled} />
    <textarea {...props} ref={input} value={value} data-kb-compose-expanded={expansion.expanded || undefined} aria-autocomplete={project ? "list" : undefined}
      aria-haspopup={project ? "listbox" : undefined} aria-expanded={open} aria-controls={open ? id : undefined}
      aria-activedescendant={files[index] ? `${id}-${index}` : undefined}
      onFocus={e => { setFocused(true); track(e.currentTarget); props.onFocus?.(e); }}
      onBlur={e => { cancelChoice(); setFocused(false); setComposing(false); props.onBlur?.(e); }}
      onSelect={e => { track(e.currentTarget); props.onSelect?.(e); }}
      onCompositionStart={e => { cancelChoice(); setComposing(true); props.onCompositionStart?.(e); }}
      onCompositionEnd={e => { setComposing(false); track(e.currentTarget); props.onCompositionEnd?.(e); }}
      onChange={e => {
        cancelChoice();
        track(e.currentTarget); onValueChange(e.currentTarget.value); setError(""); setDismissed("");
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || composing || e.keyCode === 229) { e.stopPropagation(); return; }
        const command = e.metaKey || e.ctrlKey;
        if ((open || operation.current?.phase === "preview") && e.key === "Escape" && isPlainKey(e)) {
          e.preventDefault(); e.stopPropagation(); if (!e.repeat) close(); return;
        }
        if (open && !command && !e.altKey && !e.shiftKey && ["ArrowUp", "ArrowDown"].includes(e.key)) {
          cancelChoice();
          e.preventDefault(); e.stopPropagation();
          setIndex(i => files.length ? (i + (e.key === "ArrowDown" ? 1 : -1) + files.length) % files.length : 0); return;
        }
        if (open && e.key === "Enter" && command && !e.shiftKey && !e.altKey) { e.preventDefault(); e.stopPropagation(); return; }
        if (open && !command && !e.altKey && !e.shiftKey && ["Enter", "Tab"].includes(e.key) && files[index]) {
          e.preventDefault(); e.stopPropagation(); if (!e.repeat) void choose(files[index]!); return;
        }
        if (open && !command && !e.altKey && !e.shiftKey && e.key === "Enter") {
          e.preventDefault(); e.stopPropagation();
          if (!e.repeat && result?.key !== key && !selecting) {
            choice.current = { key, text: value, start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd };
            setWaiting(true); startSearch.current?.();
          }
          return;
        }
        recallKeyDown?.(e);
        if (e.defaultPrevented) return;
        expansion.keyDown(e);
        if (e.defaultPrevented) return;
        if (isSendShortcut(e, sendMode)) { e.preventDefault(); if (!e.repeat) submit(); }
      }} />
    {open && <section className="kb-mention-menu" aria-label="工程文件补全">
      <div className="kb-mention-hint"><span>{reading ? "正在读取文件…" : selecting ? "正在保存文件快照…" : "工程文件"}</span><small>↑↓ 选择 · Enter / Tab 加入 · Esc 关闭</small></div>
      <div ref={list} id={id} role="listbox" aria-label="匹配的工程文件" aria-busy={selecting || result?.key !== key}>
        {files.map((path, i) => <button type="button" role="option" id={`${id}-${i}`} key={path} title={path} tabIndex={-1}
          aria-selected={i === index} disabled={selecting} onMouseDown={e => e.preventDefault()} onClick={() => void choose(path)}>{path}</button>)}
        {result?.key !== key ? <small role="status">{waiting ? "找到后加入 · Esc 取消…" : "查找中…"}</small> : result.error ? <small role="alert">{result.error}</small>
          : !files.length ? <small>没有匹配的文本/代码文件</small> : result.more && <small>输入更多路径缩小范围</small>}
      </div>
      {result?.key === key && result.error && <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => setRefresh(value => value + 1)}>重试文件查找</button>}
      <small>选中仅加入文件快照，不会发送消息。</small>
    </section>}
    {reading && <button type="button" onMouseDown={e => e.preventDefault()} onClick={close}>取消文件读取</button>}
    {error && <small className="kb-inline-error" role="alert">{error}</small>}
  </div>;
}
