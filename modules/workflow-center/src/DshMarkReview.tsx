import { useLayoutEffect, useRef, useState } from "react";
import type { TaskConversationProps } from "./TaskConversation";
import type { BoardTask, TaskAction } from "./local-session-client";
import { dshMarkKeys } from "./dsh-mark-keys.mjs";
import { canOrganize, TASK_LANES } from "./task-board-model";

type Props = Pick<TaskConversationProps, "client" | "organize"> & { task: BoardTask; disabled: boolean };
type Mark = { key: string; lane?: string; disposition?: string; name?: string };

function readMarks(raw: string, task: BoardTask): Mark[] {
  const board = JSON.parse(raw);
  const fields = ["lanes", "disposition", "names"];
  if (!board || !fields.some(field => Object.hasOwn(board, field))
    || fields.some(field => Object.hasOwn(board, field) && (!board[field] || typeof board[field] !== "object" || Array.isArray(board[field])))) {
    throw Error("invalid board");
  }
  const text = (field: string, key: string) => typeof board[field]?.[key] === "string" ? board[field][key] as string : undefined;
  return dshMarkKeys(task.tool, task.sessionId).map(key => ({
    key, lane: text("lanes", key), disposition: text("disposition", key), name: text("names", key),
  })).filter(mark => mark.lane || mark.disposition || mark.name);
}

const laneName = (lane?: string) => TASK_LANES.find(item => item.id === lane)?.title || lane;
function applicable(task: BoardTask, mark: Mark): TaskAction[] {
  if (task.nativeSource || task.source !== "session" || task.disposition !== "active" || !canOrganize(task)
    || ["running", "unconfirmed"].includes(task.session?.lastReply?.status || "")) return [];
  const actions: TaskAction[] = [];
  for (const { id } of TASK_LANES) {
    if (id === mark.lane && id !== "running" && !task.manualLane) actions.push(id);
  }
  if (mark.disposition === "archive" || mark.disposition === "trash") actions.push(mark.disposition);
  return actions;
}

export function DshMarkReview({ client, organize, task, disabled }: Props) {
  const [review, setReview] = useState<{ fileName: string; marks: Mark[] }>();
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const flight = useRef<AbortController | null>(null);
  const scope = client.draftScope?.();
  const mark = review?.marks.find(item => item.key === selected);
  useLayoutEffect(() => {
    setBusy(false);
    return () => { flight.current?.abort(); flight.current = null; };
  }, [client, scope, disabled, task.id, task.sessionId, task.revision]);
  function start() {
    const request = new AbortController();
    flight.current?.abort();
    flight.current = request;
    return request;
  }
  const current = (request: AbortController) => !request.signal.aborted && flight.current === request && client.draftScope() === scope;

  async function preview(file: File) {
    const request = start();
    setReview(undefined); setSelected(""); setNotice("");
    try {
      const matches = readMarks(await file.text(), task);
      if (!current(request)) return;
      setReview({ fileName: file.name, marks: matches });
      if (!matches.length) setNotice("文件里没有与这张卡匹配的 DSH 标记。");
    } catch {
      if (current(request)) setNotice("无法读取标记，请选择 DSH 的 handoff-board.json。");
    }
  }

  async function apply(action: TaskAction) {
    if (!mark || disabled || !scope || busy || !applicable(task, mark).includes(action)) return;
    const request = start();
    setBusy(true); setNotice("");
    try {
      const fresh = await client.task(task.id, request.signal);
      if (!current(request)) return;
      if (fresh.id !== task.id || fresh.sessionId !== task.sessionId || fresh.tool !== task.tool
        || fresh.revision !== task.revision || !applicable(fresh, mark).includes(action)) {
        setSelected(""); setNotice("当前卡已变化，请刷新后重新核对。"); return;
      }
      await organize([fresh], action);
    } catch {
      if (current(request)) setNotice("操作未确认，请刷新看板核对。");
    } finally {
      if (current(request)) setBusy(false);
    }
  }

  return <section className="kb-source-review" aria-label="DSH 旧标记">
    <button type="button" disabled={disabled || busy} onClick={() => fileInput.current?.click()}>核对 DSH 标记文件</button>
    <input ref={fileInput} type="file" hidden aria-label="选择 DSH 标记文件" accept=".json,application/json" disabled={disabled || busy}
      onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void preview(file);
      }} />
    {review && <p>已读取 {review.fileName}</p>}
    {!!review?.marks.length && <>
      <p>当前卡 {task.title} · {task.project || "未分组"} · {task.sessionId}</p>
      <label>选取 DSH 标记 <select value={selected} disabled={disabled || busy} onChange={event => { setSelected(event.target.value); setNotice(""); }}>
        <option value="">选择要用于当前卡的标记</option>
        {review.marks.map(item => <option key={item.key} value={item.key}>{item.key}</option>)}
      </select></label>
    </>}
    {mark && <>
      {mark.key !== task.sessionId && <p>这条旧标记只记录了原生会话 ID，请核对当前卡的来源。</p>}
      {mark.name && <p>DSH 中的名称：{mark.name}</p>}
      {mark.lane && <p>原进度：{laneName(mark.lane)} · 当前进度：{laneName(task.lane)}{task.manualLane && "（手动）"}</p>}
      {mark.disposition && <p>原处置：{mark.disposition === "archive" ? "归档" : mark.disposition === "trash" ? "回收站" : mark.disposition}</p>}
      {applicable(task, mark).map(action => <button type="button" key={action} disabled={disabled || busy} onClick={() => void apply(action)}>
        {action === "archive" ? "确认归档当前卡" : action === "trash" ? "确认将当前卡移入回收站" : "确认将当前卡进度设为「" + laneName(action) + "」"}
      </button>)}
      {!applicable(task, mark).length && <p>当前卡没有可应用的进度或处置。</p>}
    </>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
