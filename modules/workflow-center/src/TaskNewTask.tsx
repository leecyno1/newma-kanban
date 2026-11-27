import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { LocalSessionError, type BoardTask, type TaskWrite, type createLocalSessionClient } from "./local-session-client";
import { TOOL_NAMES } from "./task-board-model";
import { createReceiptRecords } from "./receipt-records";
import { composerStorage } from "./composer-storage";
import { independentTaskPreferences, seedIndependentTaskPreferences } from "./task-execution-preferences";

type Creation = { draft: TaskWrite; status: "editing" | "pending" | "unconfirmed" | "created"; error?: string };
const useCreation = createReceiptRecords<Creation>();

/** Creates a separate pending card, never a CLI run or a history branch. */
export function TaskNewTask({ source, client, available, changed, openTask, close }: {
  source: BoardTask; client: ReturnType<typeof createLocalSessionClient>; available: boolean;
  changed: () => Promise<void>; openTask: (id: string) => void; close: () => void;
}) {
  const storage = composerStorage(client, "new-task", source.id);
  const receipt = useCreation(client, source.id);
  const [preferences] = useState(() => independentTaskPreferences(client, source));
  const [initial] = useState<Creation>(() => {
    const stored = storage.read<Creation>();
    if (stored.value?.draft?.id && ["editing", "pending", "unconfirmed", "created"].includes(stored.value.status))
      return { ...stored.value, status: stored.value.status === "pending" ? "unconfirmed" : stored.value.status };
    return { draft: { id: crypto.randomUUID(), title: "", description: "", project: source.project || "",
      tool: preferences.adapter?.replace(/-(native|cli)$/, "") || source.tool || "codex", model: preferences.model || "" },
      status: "editing", error: stored.error };
  });
  const value = receipt.value || initial, { draft, status } = value;
  const title = useRef<HTMLInputElement>(null), root = useRef<HTMLElement>(null), alive = useRef(true), opening = useRef(false);
  const [checking, setChecking] = useState(false), [note, setNote] = useState("");
  const sameScope = () => client.draftScope?.() === storage.scope;
  const current = () => receipt.get() || initial;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useLayoutEffect(() => { (title.current || root.current?.querySelector<HTMLButtonElement>(".kb-primary"))?.focus({ preventScroll: true }); }, [status === "created", draft.id]);
  function store(next: Creation) {
    const error = storage.save(next);
    receipt.set(next);
    if (alive.current) setNote(error);
    return !error;
  }
  function update(update: Partial<TaskWrite>) {
    if (!sameScope() || current().status !== "editing") return;
    store({ ...current(), draft: { ...current().draft, ...update }, error: "" });
  }
  function seed(saved: TaskWrite) {
    seedIndependentTaskPreferences(client, saved.id, { ...preferences, model: saved.model,
      ...(saved.tool !== (preferences.adapter?.replace(/-(native|cli)$/, "") || source.tool)
        ? { adapter: undefined, effort: undefined, variant: undefined } : {}) });
  }
  async function open(id: string) {
    if (!available || !sameScope() || opening.current) return;
    opening.current = true;
    try {
      await changed();
      if (alive.current && sameScope()) openTask(id);
    } catch {
      if (alive.current && sameScope()) store({ ...current(), error: "任务已保存，列表刷新失败；可再次打开，不会重复创建。" });
    } finally { opening.current = false; }
  }
  async function save() {
    const item = current();
    if (!available || !sameScope() || item.status !== "editing" || !item.draft.title.trim()) return;
    if (!store({ ...item, status: "pending", error: "" })) {
      receipt.set(item); return;
    }
    try {
      const task = await client.createTask(item.draft);
      if (task.id !== item.draft.id) throw Error("返回的任务身份不一致");
      if (!sameScope()) return;
      if (current().status === "created") return;
      seed(item.draft);
      store({ ...item, status: "created", error: "" });
      await open(task.id);
    } catch (failure) {
      if (!sameScope() || current().status === "created") return;
      const rejected = failure instanceof LocalSessionError && [400, 401, 403, 404, 409, 422].includes(failure.status);
      store({ ...item, status: rejected ? "editing" : "unconfirmed",
        error: (failure instanceof Error ? failure.message : "保存结果待核验") + (rejected ? "；内容保留，请核对后保存。" : "；先核验结果，不会自动重复创建。") });
    }
  }
  async function verify() {
    if (!available || !sameScope() || checking || opening.current) return;
    setChecking(true);
    try {
      const task = await client.task(draft.id);
      if (!sameScope()) return;
      if (task.id !== draft.id) throw Error("返回的任务身份不一致");
      seed(draft); store({ ...current(), status: "created", error: "" });
    } catch (failure) {
      if (!sameScope() || current().status === "created") return;
      const missing = failure instanceof LocalSessionError && failure.status === 404;
      const pending = current().status === "pending";
      store({ ...current(), ...(missing && !pending ? { status: "editing" as const } : {}),
        error: missing ? pending ? "保存请求仍在处理中，暂未查到结果；请稍后核验。" : "尚未找到任务，可手动重试保存；仍沿用同一任务编号。" : "暂时无法核验，请稍后重试；不会重复创建。" });
    } finally { if (alive.current) setChecking(false); }
  }
  return <section ref={root} className="kb-task-new" role="group" aria-label="新建独立任务" data-kb-child-layer>
    <header><strong>新建独立任务</strong><button type="button" data-kb-child-layer-close aria-label="关闭新建任务" onClick={close}>关闭</button></header>
    <small>复用项目标签和 Agent 偏好，不继承对话、附件或额外权限。只保存待办，启动前请核对目录。</small>
    {status === "created" ? <div className="kb-export-controls"><span role="status">已保存：{draft.title}</span>
      <button type="button" className="kb-primary" disabled={!available} onClick={() => void open(draft.id)}>打开已创建任务</button>
      <button type="button" disabled={!available} onClick={() => { store({ draft: { ...draft, id: crypto.randomUUID(), title: "", description: "" }, status: "editing" }); }}>再建一个</button></div>
      : <fieldset disabled={status !== "editing"}>
        <label>任务标题<input ref={title} aria-label="新任务标题" value={draft.title} maxLength={240} onChange={event => update({ title: event.target.value })} /></label>
        <label>详细需求<textarea aria-label="新任务详细需求" value={draft.description} rows={3} maxLength={16000} onChange={event => update({ description: event.target.value })} /></label>
        <div className="kb-task-new-fields">
          <label>项目<input aria-label="新任务项目" value={draft.project} maxLength={500} onChange={event => update({ project: event.target.value })} /></label>
          <label>Agent<select aria-label="新任务Agent" value={draft.tool} onChange={event => update({ tool: event.target.value, model: "" })}>{Object.entries(TOOL_NAMES).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
          <label>模型偏好<input aria-label="新任务模型偏好" value={draft.model} maxLength={200} placeholder="沿用 CLI 配置" onChange={event => update({ model: event.target.value })} /></label>
        </div>
      </fieldset>}
    <div className="kb-export-controls">
      {status === "editing" && <button type="button" className="kb-primary" disabled={!available || !draft.title.trim()} onClick={() => void save()}>保存并打开任务</button>}
      {(status === "pending" || status === "unconfirmed") && <><span role="status">{status === "pending" ? "正在保存；关闭后也不会重复提交。" : "保存结果待核验，需求已保留。"}</span>
        <button type="button" disabled={!available || checking} onClick={() => void verify()}>{checking ? "正在核验…" : "核验新任务"}</button></>}
      {!available && <small role="status">连接恢复后再保存；草稿保留。</small>}
    </div>
    {value.error && <p role="alert" className="kb-inline-error">{value.error}</p>}
    {note && <p role="status" className="kb-inline-error">{note}</p>}
  </section>;
}
