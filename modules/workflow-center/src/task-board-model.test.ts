import { describe, it, expect, vi } from "vitest";
import { selectTasks, isStale, TASK_LANES, mergeBoardSnapshot, latestReply, canOrganize, taskSummary, originalReplyLabel, taskCompletionBlock,
  taskAttentionPriority, taskPrimaryAction, countTaskViews, taskFilterFacets } from "./task-board-model";
import { taskPriorityReview, taskPriorityWork } from "./task-priority";
import { projectPathKey } from "./task-board-model";
import type { BoardTask, BoardSnapshot, ReplyReceipt } from "./local-session-client";

it("shows a different unresolved native receipt before a newer reviewed receipt", () => {
  const reviewed = { id: "new", sessionId: "s", status: "reviewed", answer: "", error: "", startedAt: "2026-01-02T00:00:00Z" } as const;
  const unknown = { id: "old", sessionId: "s", status: "unconfirmed", answer: "", error: "", startedAt: "2026-01-01T00:00:00Z" } as const;
  expect(latestReply(reviewed, unknown)).toBe(unknown);
  expect(latestReply(reviewed, { ...unknown, id: "new" })).toBe(reviewed);
});

it("labels manual review without claiming delivery succeeded", () => {
  expect(originalReplyLabel("reviewed")).toBe("已人工核验 · 投递结果仍未知");
  expect(originalReplyLabel("unconfirmed")).toBe("需要核验发送结果");
});
const task = (values: Partial<BoardTask> = {}): BoardTask => ({
  id:"a",sessionId:null,title:"显卡比价",description:"",project:"工具",tool:"codex",model:"",
  lane:"todo",disposition:"active",previousDisposition:"active",source:"manual",
  createdAt:"2026-10-01T00:00:00Z",updatedAt:"2026-10-01T00:00:00Z",revision:1,manualLane:true,running:false,session:null,...values,
});
describe("task matrix",()=>{
  it("shows acceptance consistently and distinguishes a delivery from its finished turn", () => {
    const run = { status: "completed" } as BoardTask["currentRun"];
    expect(taskSummary(task({ lane: "done", currentRun: run }))).toBe("已由你确认完成");
    expect(taskSummary(task({ lane: "done" }))).toBe("已由你确认完成");
    const session = { status: "idle", lastTurnStatus: "completed", lastTurnId: "previous",
      lastReply: { status: "delivered", id: "r", turnId: "sent" } } as NonNullable<BoardTask["session"]>;
    const row = task({ lane: "review", session });
    expect(taskCompletionBlock(row)).toBe("已投递 · 等待核验本轮结束");
    expect(taskPrimaryAction(row).action).toBe("open");
    const returned = { ...row, session: { ...session, lastTurnId: "sent" } };
    expect(taskCompletionBlock(returned)).toBeUndefined();
    expect(taskSummary(returned)).toBe("结果待验收");
    expect(taskCompletionBlock({ ...row, settledReplyId: "r" })).toBeUndefined();
  });
  it("labels uncertain decisions separately and preserves the running-task lock", () => {
    const currentRun = { status: "running", pendingApprovals: 0, unconfirmedDecisions: 2 } as BoardTask["currentRun"];
    const row = task({ lane: "review", running: true, currentRun });
    expect(taskSummary(row)).toBe("审批/回答待核验 · 2 项");
    expect(selectTasks([row], { view: "attention" })).toEqual([row]);
    expect(canOrganize(row)).toBe(false);
    expect(taskSummary({ ...row, currentRun: { ...currentRun!, pendingApprovals: 1 } })).toBe("等你审批或回答 · 1 项；审批/回答待核验 · 2 项");
    expect(taskSummary({ ...row, running: false, currentRun: { ...currentRun!, status: "completed" } })).toBe("结果待验收");
  });
  it("distinguishes verified waits, failures and historical states without changing lanes", () => {
    const input = task({ id: "input", lane: "running", running: true, currentRun: { status: "running", pendingApprovals: 1 } as BoardTask["currentRun"] });
    const result = task({ id: "result", lane: "review", currentRun: { status: "completed" } as BoardTask["currentRun"] });
    const failed = task({ id: "failed", lane: "incomplete", manualLane: false, currentRun: { status: "failed" } as BoardTask["currentRun"] });
    const session = { tool: "codex", status: "attention", statusReason: "运行端观察到等待", waitingFor: ["approval"] } as BoardTask["session"];
    const source = task({ id: "source", lane: "incomplete", sessionId: "s", session });
    const history = task({ id: "history", lane: "review", sessionId: "old",
      session: { ...session!, waitingFor: undefined, statusReason: "原会话等待审批/输入，请在原工具处理" } });
    const archived = { ...input, id: "archived", disposition: "archive" } as const;
    const done = { ...result, id: "done", lane: "done" } as const;
    const working = { ...input, id: "working", lane: "review", currentRun: { ...input.currentRun!, pendingApprovals: 0 } } as const;
    const tasks = [history, done, result, working, archived, failed, input, source];
    const filter = { view: "attention", query: "", tool: "", project: "" } as const;
    const visible = selectTasks(tasks, filter);
    expect(visible.sort((a, b) => taskAttentionPriority(a) - taskAttentionPriority(b)).map(t => t.id))
      .toEqual(["input", "source", "failed", "result", "history"]);
    expect(countTaskViews(tasks).attention).toBe(visible.length);
    expect(taskFilterFacets(tasks, filter).views.attention).toBe(visible.length);
    expect(taskPrimaryAction(input)).toMatchObject({ action: "open", label: "处理确认" });
    expect(taskPrimaryAction(source)).toMatchObject({ action: "open", label: "查看原会话" });
    expect(taskPrimaryAction(archived).action).toBe("restore");
    expect(taskPrimaryAction(result).action).toBe("done");
    expect(taskPrimaryAction(history).action).toBe("open");
    expect(taskSummary(failed)).toBe("执行失败");
    expect(taskSummary(history)).toBe("状态待核验");
  });
  it("keeps newer native state when a single-card read and board snapshot arrive out of order", () => {
    const live = { id: "claude:one", status: "running", active: true, stateObservedAt: 200 } as NonNullable<BoardTask["session"]>;
    const saved = task({ sessionId: live.id, session: live, source: "session", running: true });
    const current = { tasks: [saved], fetchedAt: "2026-11-04T01:00:00Z" } as BoardSnapshot;
    const incoming = { ...current, tasks: [{ ...saved, revision: 2, title: "更新的卡片标题", running: false,
      session: { ...live, status: "idle" as const, active: false, stateObservedAt: 100 } }] };
    const result = mergeBoardSnapshot(current, incoming).tasks[0]!;
    expect(result.title).toBe("更新的卡片标题");
    expect(result.revision).toBe(2);
    expect(result.session).toBe(live);
    expect(result.running).toBe(true);
    const completed = { ...result, running: false, session: { ...live, status: "idle" as const, active: false, stateObservedAt: 300 } };
    expect(mergeBoardSnapshot({ ...current, tasks: [result] }, { ...current, tasks: [completed] }).tasks[0]).toBe(completed);
  });
  it("does not organize or restart a completed task while its file restoration is unresolved", () => {
    for (const status of ["submitting", "unconfirmed"] as const) {
      expect(canOrganize(task({ currentRun: { status: "completed", fileRestore: { status } } as BoardTask["currentRun"] }))).toBe(false);
    }
    for (const status of ["restored", "rejected"] as const) {
      expect(canOrganize(task({ currentRun: { status: "completed", fileRestore: { status } } as BoardTask["currentRun"] }))).toBe(true);
    }
  });
  it("reuses large unchanged heartbeat records without serializing their content", () => {
    const large = "合成回复".repeat(60000);
    const current = { tasks: [task({ currentRun: { id: "run", answer: large, inputs: { one: { text: "补充", status: "delivered" } } } as unknown as BoardTask["currentRun"] })], fetchedAt: "2026-10-28T01:00:00Z" } as BoardSnapshot;
    const incoming = structuredClone(current); incoming.fetchedAt = "2026-10-28T01:00:01Z";
    const stringify = vi.spyOn(JSON, "stringify");
    const result = mergeBoardSnapshot(current, incoming);
    const calls = stringify.mock.calls.length; stringify.mockRestore();
    expect(calls).toBe(0);
    expect(result.tasks).toBe(current.tasks);
    const next = structuredClone(incoming); next.tasks[0]!.currentRun!.inputs!.one!.text = "更新";
    expect(mergeBoardSnapshot(result, next).tasks[0]!.currentRun!.inputs!.one!.text).toBe("更新");
  });
  it("reuses identical task records on heartbeat without freezing same-revision native state",()=>{
    const current = { tasks: [task(), task({ id: "b" })], fetchedAt: "2026-10-28T01:00:00Z" } as BoardSnapshot;
    const heartbeat = mergeBoardSnapshot(current, { ...structuredClone(current), fetchedAt: "2026-10-28T01:00:01Z" });
    expect(heartbeat.tasks).toBe(current.tasks);
    expect(heartbeat.fetchedAt).toBe("2026-10-28T01:00:01Z");
    const changed = structuredClone(heartbeat);
    changed.tasks[1]!.running = true;
    changed.tasks[1]!.session = { statusReason: "needs input" } as BoardTask["session"];
    const next = mergeBoardSnapshot(heartbeat, changed);
    expect(next.tasks[0]).toBe(current.tasks[0]);
    expect(next.tasks[1]).not.toBe(current.tasks[1]);
    expect(next.tasks[1]!.running).toBe(true);
    expect(next.tasks[1]!.session?.statusReason).toBe("needs input");
  });
  it("preserves new snapshot order and restores cleared optional run state",()=>{
    const current = { tasks: [task({ currentRun: { pendingApprovals: 1 } as BoardTask["currentRun"] }), task({ id: "b" })], fetchedAt: "2026-10-28T01:00:00Z" } as BoardSnapshot;
    const changed = structuredClone(current);
    delete changed.tasks[0]!.currentRun;
    changed.tasks.reverse();
    const next = mergeBoardSnapshot(current, changed);
    expect(next.tasks.map(row => row.id)).toEqual(["b", "a"]);
    expect(next.tasks[0]).toBe(current.tasks[1]);
    expect(next.tasks[1]!.currentRun).toBeUndefined();
  });
  it("distinguishes queued work and protects unconfirmed board executions",()=>{
    const queued=task({running:true,currentRun:{status:"queued"} as BoardTask["currentRun"]});
    expect(taskSummary(queued)).toBe("排队中");
    expect(canOrganize(queued)).toBe(false);
    expect(canOrganize(task({currentRun:{status:"unconfirmed"} as BoardTask["currentRun"]}))).toBe(false);
    expect(canOrganize(task({currentRun:{status:"completed"} as BoardTask["currentRun"]}))).toBe(true);
  });
  it("prefers terminal native receipts and newer executions without undoing a local send",()=>{
    const local={id:"one",status:"running",startedAt:"2026-10-25T01:00:00Z"} as ReplyReceipt;
    const completed={...local,status:"completed"} as ReplyReceipt;
    expect(latestReply(local,completed)).toBe(completed);
    const streamed = { ...completed, answer: "streamed body" };
    expect(latestReply(streamed, { ...completed, answer: "" })).toBe(streamed);
    const newer={...local,id:"two",startedAt:"2026-10-25T01:00:01Z"};
    expect(latestReply(completed,newer)).toBe(newer);
    expect(latestReply(newer,completed)).toBe(newer);
  });
  it("does not roll back a confirmed change or erase a new task with a late snapshot",()=>{
    const snapshot=(tasks:BoardTask[],fetchedAt="2026-10-25T01:00:00Z")=>({tasks,fetchedAt} as BoardSnapshot);
    const current=snapshot([task({revision:3,disposition:"archive"}),task({id:"new"})]);
    const next=mergeBoardSnapshot(current,snapshot([task({revision:2})],"2026-10-25T01:00:01Z"));
    expect(next.tasks.map(t=>[t.id,t.disposition])).toEqual([["a","archive"],["new","active"]]);
    expect(mergeBoardSnapshot(next,current)).toBe(next);
  });
  it("keeps a newer local task edit while accepting newer state for the same native session", () => {
    const session = { id: "s1", status: "idle", statusReason: "旧状态", stateObservedAt: 10 } as BoardTask["session"];
    const current = { tasks: [task({ sessionId: "s1", session, revision: 3, disposition: "archive", lane: "done" })], fetchedAt: "2026-10-28T01:00:00Z" } as BoardSnapshot;
    const incoming = structuredClone(current); incoming.fetchedAt = "2026-10-28T01:00:01Z";
    incoming.tasks[0]!.revision = 2; incoming.tasks[0]!.disposition = "active"; incoming.tasks[0]!.lane = "running";
    incoming.tasks[0]!.session = { ...session!, status: "running", statusReason: "正在执行", stateObservedAt: 11 };
    const merged = mergeBoardSnapshot(current, incoming).tasks[0]!;
    expect(merged.revision).toBe(3); expect(merged.disposition).toBe("archive"); expect(merged.lane).toBe("done");
    expect(merged.session?.statusReason).toBe("正在执行"); expect(merged.running).toBe(true);
    expect(canOrganize(merged)).toBe(false);
  });
  it("never mixes an older, unidentified, or different native session into a newer task", () => {
    const session = { id: "s1", status: "running", stateObservedAt: 10 } as BoardTask["session"];
    const current = { tasks: [task({ sessionId: "s1", session, revision: 3, running: true })], fetchedAt: "2026-10-28T01:00:00Z" } as BoardSnapshot;
    for (const nextSession of [{ ...session!, stateObservedAt: 9, status: "idle" }, { ...session!, id: "other", stateObservedAt: 11 }, { ...session!, stateObservedAt: undefined }]) {
      const incoming = structuredClone(current); incoming.fetchedAt = "2026-10-28T01:00:01Z";
      incoming.tasks[0]!.revision = 2; incoming.tasks[0]!.session = nextSession as BoardTask["session"];
      expect(mergeBoardSnapshot(current, incoming).tasks[0]).toBe(current.tasks[0]);
    }
  });
  it("retains the active board run even if a fresher source session is idle", () => {
    const session = { id: "s1", status: "running", stateObservedAt: 10 } as BoardTask["session"];
    const current = { tasks: [task({ sessionId: "s1", session, revision: 3, running: true, currentRun: { status: "running" } as BoardTask["currentRun"] })], fetchedAt: "2026-10-28T01:00:00Z" } as BoardSnapshot;
    const incoming = structuredClone(current); incoming.fetchedAt = "2026-10-28T01:00:01Z";
    incoming.tasks[0]!.revision = 2; incoming.tasks[0]!.session = { ...session!, status: "idle", stateObservedAt: 11 };
    const merged = mergeBoardSnapshot(current, incoming).tasks[0]!;
    expect(merged.session?.status).toBe("idle"); expect(merged.running).toBe(true);
  });
  it("treats a newer native reply as running even when the session itself is idle", () => {
    const session = { id: "s1", status: "idle", stateObservedAt: 10 } as BoardTask["session"];
    const current = { tasks: [task({ sessionId: "s1", session, revision: 3 })], fetchedAt: "2026-10-28T01:00:00Z" } as BoardSnapshot;
    const incoming = structuredClone(current); incoming.fetchedAt = "2026-10-28T01:00:01Z";
    incoming.tasks[0]!.revision = 2;
    incoming.tasks[0]!.session = { ...session!, stateObservedAt: 11, lastReply: { id: "reply", sessionId: "s1", status: "running", answer: "", error: "" } };
    expect(mergeBoardSnapshot(current, incoming).tasks[0]!.running).toBe(true);
  });
  it("recovers a known session after a local edit while retaining that edit", () => {
    const current = { tasks: [task({ sessionId: "s1", session: null, title: "已编辑", revision: 3 })], fetchedAt: "2026-10-28T01:00:00Z" } as BoardSnapshot;
    const incoming = structuredClone(current); incoming.fetchedAt = "2026-10-28T01:00:01Z";
    incoming.tasks[0]!.revision = 2; incoming.tasks[0]!.title = "旧标题";
    incoming.tasks[0]!.session = { id: "s1", status: "running", stateObservedAt: 11 } as BoardTask["session"];
    const merged = mergeBoardSnapshot(current, incoming).tasks[0]!;
    expect(merged.title).toBe("已编辑"); expect(merged.session?.id).toBe("s1"); expect(merged.running).toBe(true);
  });
  it("uses five full width status columns",()=>expect(TASK_LANES.map(l=>l.id)).toEqual(["todo","incomplete","running","review","done"]));
  it("archived and deleted records do not leak into ordinary search",()=>{
    const rows=[task(),task({id:"b",disposition:"archive"}),task({id:"c",disposition:"trash"})];
    expect(selectTasks(rows,{view:"active",query:"显卡"}).map(t=>t.id)).toEqual(["a"]);
    expect(selectTasks(rows,{view:"trash"}).map(t=>t.id)).toEqual(["c"]);
  });
  it("filters attention independently of source type",()=>{
    expect(selectTasks([task(),task({id:"b",lane:"review"})],{view:"attention"}).map(t=>t.id)).toEqual(["b"]);
  });
  it("never marks running or completed work as dormant",()=>{
    const time=Date.parse("2026-10-25T00:00:00Z");
    expect(isStale(task(),time)).toBe(true);
    expect(isStale(task({running:true}),time)).toBe(false);
    expect(isStale(task({lane:"done"}),time)).toBe(false);
  });
  it("project filter uses real source directory when available",()=>{
    const row=task({session:{cwd:"/a/project"} as BoardTask["session"]});
    expect(selectTasks([row],{view:"active",project:"/a/project"})).toHaveLength(1);
    expect(selectTasks([row],{view:"active",project:"/b/project"})).toHaveLength(0);
  });
});

it("shares multi-word matches and project keys between cards and facet counts", () => {
  const row = task({ title: "FOF 控制台", tool: "qoder", session: { cwd: "/Repo/" } as BoardTask["session"] });
  const other = { ...row, id: "other", session: { cwd: "/Repo" } as BoardTask["session"] };
  const filter = { view: "active", query: " QODER   fof ", tool: "", project: "/Repo/" } as const;
  expect(selectTasks([row, other], filter)).toEqual([row, other]);
  expect(selectTasks([row], { ...filter, query: "FOF 缺词" })).toEqual([]);
  const facets = taskFilterFacets([row, other], filter);
  expect(facets.views.active).toBe(2);
  expect([...facets.projects.keys()]).toEqual(["/Repo"]);
  expect(selectTasks([row], { ...filter, project: "/repo" })).toEqual([]);
  for (const path of ["/", "C:\\", "C:/"]) expect(projectPathKey(path)).toBe(path);
  expect(projectPathKey("C:\\Repo\\")).toBe("C:\\Repo");
  expect(projectPathKey("\\\\host\\share\\")).toBe("\\\\host\\share");
  expect(projectPathKey("/folder/literal\\")).toBe("/folder/literal\\");
});

it("distinguishes a prestart assessment from an old missing work identifier", () => {
  const row = task({ priority: { important: true, urgent: false, complexity: null }, observedTurnId: "one" });
  expect(taskPriorityReview(row, "2026-12-05")).toBe("");
  const prestart = { ...row, priorityReviewedWork: "before-first-run" };
  expect(taskPriorityReview(prestart, "2026-12-05")).toBe("");
  expect(taskPriorityReview({ ...prestart, firstStartedRunId: "first" }, "2026-12-05")).toBe("已首次开工");
});

it("shows the timestamp of the last Qoder event while live status is unknown", () => {
  const row = task({ lane: "running", sessionId: "qoder:test", tool: "qoder", session: {
    id: "qoder:test", status: "unknown", lastActivityAt: "2026-12-04T07:15:00Z",
  } as BoardTask["session"] });
  expect(taskSummary(row)).toMatch(/运行状态待核验.*最后活动.*2026/);
  expect(taskCompletionBlock(row)).toBeTruthy();
});

it("keeps silent Qoder work unconfirmed even after moving columns, but accepts a returned Claude run", () => {
  const session = { status: "unknown", lastActivityAt: "2026-12-05T08:00:00Z",
    lastReply: { id: "old", status: "completed" } } as NonNullable<BoardTask["session"]>;
  const stale = task({ tool: "qoder", lane: "review", session, qoderRunObserved: true });
  expect(taskCompletionBlock(stale)).toBeTruthy();
  expect(taskPrimaryAction(stale).label).toBe("查看状态");
  const returned = task({ source: "session", tool: "claude", lane: "review", observedRunReturn: true,
    session: { status: "unknown" } as BoardTask["session"] });
  expect(taskPrimaryAction(returned).label).toBe("确认完成");
});

it("invalidates a queued priority draft when the same business run actually starts", () => {
  const queued = task({ currentRun: { id: "job" } as BoardTask["currentRun"], priorityReviewedWork: "before-first-run" });
  expect(taskPriorityWork(queued)).toBe("before-first-run:job");
  expect(taskPriorityWork({ ...queued, firstStartedRunId: "job" })).toBe("run:job");
});
