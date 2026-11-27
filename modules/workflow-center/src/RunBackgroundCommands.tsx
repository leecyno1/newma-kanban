import { memo, useEffect, useRef, useState } from "react";
import type { BackgroundTerminal, BoardRun, createLocalSessionClient } from "./local-session-client";
import { BackgroundCommandOutput } from "./BackgroundCommandOutput";

type Client = ReturnType<typeof createLocalSessionClient>;
type Row = BackgroundTerminal & { pageCursor?: string; retained?: "stopped" | "not-listed" };
type Flight = { kind: "read" | "stop"; controller?: AbortController; timer?: ReturnType<typeof setTimeout> };
const identity = (row: Row) => JSON.stringify([row.itemId, row.processId]);

export const RunBackgroundCommands = memo(function RunBackgroundCommands({ run, client, available, afterTurn = false, outputEnabled = false }: {
  run: BoardRun; client: Client; available: boolean; afterTurn?: boolean; outputEnabled?: boolean;
}) {
  const key = JSON.stringify([client.draftScope?.(), run.taskId, run.id]);
  const active = available && (run.status === "running" || afterTurn && run.status === "completed");
  const [opened, setOpened] = useState(false), [busy, setBusy] = useState(false);
  const [snapshot, setSnapshot] = useState<{ client: Client; key: string; rows: Row[]; nextCursor: string | null; pages: number }>();
  const [note, setNote] = useState(""), [arming, setArming] = useState<string>();
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const flight = useRef<Flight | undefined>(undefined);
  const current = useRef({ client, key, active }); current.current = { client, key, active };
  const data = snapshot?.client === client && snapshot.key === key ? snapshot : undefined;
  const listed = data?.rows.filter(row => !row.retained).length ?? 0;
  const retained = (data?.rows.length ?? 0) - listed;

  function discard() {
    if (flight.current) { clearTimeout(flight.current.timer); flight.current.controller?.abort(); flight.current = undefined; }
  }
  useEffect(() => {
    setOpened(false); setBusy(false); setSnapshot(undefined); setNote(""); setArming(undefined); setNeedsRefresh(false);
    return discard;
  }, [client, key]);
  useEffect(() => {
    if (!active) { discard(); setBusy(false); setArming(undefined); }
  }, [active]);

  function accepts(job: Flight) {
    return flight.current === job && current.current.client === client && current.current.key === key && current.current.active;
  }
  function begin(kind: Flight["kind"]) {
    const job: Flight = { kind, controller: kind === "read" ? new AbortController() : undefined };
    job.timer = setTimeout(() => {
      if (!accepts(job)) return;
      discard(); setBusy(false); setArming(undefined);
      if (kind === "stop") setNeedsRefresh(true);
      setNote(kind === "read" ? "后台命令读取超时，请手动刷新。" : "停止结果待核验，请刷新列表；停止请求未被取消，不会自动重发。");
    }, kind === "read" ? 15000 : 35000);
    flight.current = job; setBusy(true); setNote("");
    return job;
  }
  async function read(more = false) {
    if (!active || flight.current || more && (!data?.nextCursor || needsRefresh)) return;
    const cursor = more ? data!.nextCursor! : undefined;
    const job = begin("read"); setArming(undefined);
    try {
      // Refresh the loaded window, following new cursors rather than stale page boundaries.
      const rows: Row[] = [];
      let pageCursor = cursor, nextCursor: string | null = null, pages = 0;
      const pageLimit = more ? 1 : data?.pages ?? 1;
      do {
        const page = await client.backgroundTerminals(run.taskId, run.id, pageCursor, job.controller!.signal);
        if (!accepts(job)) return;
        rows.push(...page.data.map(row => ({ ...row, pageCursor })));
        nextCursor = page.nextCursor; pages++;
        pageCursor = nextCursor ?? undefined;
      } while (nextCursor && pages < pageLimit);
      setSnapshot(previous => {
        const known = previous?.client === client && previous.key === key ? previous.rows : [];
        const incoming = new Map(rows.map(row => [identity(row), row]));
        return { client, key, rows: [
          ...known.map(old => incoming.get(identity(old)) ?? (more || old.retained === "stopped" ? old : { ...old, retained: "not-listed" as const })),
          ...Array.from(incoming.values()).filter(row => !known.some(old => identity(old) === identity(row))),
        ], nextCursor, pages: more ? (previous?.pages ?? 0) + pages : pages };
      });
      setNeedsRefresh(false);
    } catch (error) {
      if (accepts(job)) setNote(error instanceof Error ? error.message : "后台命令暂不可读，请手动刷新。");
    } finally {
      if (flight.current === job) { discard(); setBusy(false); }
    }
  }
  async function stop(row: Row) {
    if (!active || row.retained || flight.current || needsRefresh || arming !== identity(row)) return;
    const job = begin("stop"); setArming(undefined);
    try {
      const receipt = await client.stopBackgroundTerminal(run.taskId, run.id, row.itemId, row.processId, row.pageCursor);
      if (!accepts(job)) return;
      if (receipt.terminated === true) {
        setSnapshot(previous => previous && ({ ...previous, rows: previous.rows.map(item => identity(item) === identity(row) ? { ...item, retained: "stopped" } : item) }));
        setNote("原生连接已确认停止此后台命令；其他命令继续。");
      } else { setNeedsRefresh(true); setNote("原生连接未确认终止，请刷新列表核验；不会自动重发。"); }
    } catch (error) {
      if (accepts(job)) { setNeedsRefresh(true); setNote((error instanceof Error ? error.message + "；" : "") + "请刷新列表核验，不会自动重发。"); }
    } finally {
      if (flight.current === job) { discard(); setBusy(false); }
    }
  }
  if (!active && !opened && !data) return null;
  return <section className="kb-tool-step kb-background-commands" aria-label="原生后台命令">
    <div className="kb-background-toolbar"><button type="button" data-kb-background-trigger={active ? "" : undefined} aria-expanded={opened} onClick={() => {
      setOpened(!opened); setArming(undefined);
      if (!opened && active) void read();
      else if (flight.current?.kind === "read") { discard(); setBusy(false); }
    }}>后台命令{data ? ` · ${listed}${data.nextCursor ? "+" : ""}${retained ? ` · ${retained}快照` : ""}` : ""}</button>
      {opened && active && <button type="button" disabled={busy} title="重新读取已加载页；不自动扩展到更多页" onClick={() => void read()}>刷新列表</button>}
      {opened && busy && <small role="status">{flight.current?.kind === "stop" ? "正在停止…" : "正在读取…"}</small>}
    </div>
    {(opened || data) && <div className="kb-tool-details" hidden={!opened}>
      <small>{active ? (run.status === "completed" ? "保留的原生连接 · 服务重启后不能恢复 · 列表按需读取" : "当前原生连接的后台命令 · 列表按需读取 · 不是工程终端") : "本轮已结束或连接不可操作，列表仅为上次快照"}</small>
      {note && <small role="status">{note}</small>}
      {data && !data.rows.length && <small>本次读取未发现后台命令。</small>}
      {data?.rows.map(row => <div className="kb-background-command" role="group" aria-label={`后台命令：${row.command}`} key={identity(row)}>
        <pre>{row.command}</pre><small>{row.cwd}{!row.retained && row.cpuPercent !== undefined && ` · CPU ${row.cpuPercent}%`}{!row.retained && row.rssKb !== undefined && ` · 内存 ${(row.rssKb / 1024).toFixed(1)} MB`}</small>
        {row.retained && <small>{row.retained === "stopped" ? "已停止 · 保留本页输出快照" : "本次读取未列出 · 仅保留本页快照，不代表执行成功"}</small>}
        {outputEnabled && <BackgroundCommandOutput key={key + identity(row)} run={run} row={row} client={client} active={active && opened && !row.retained} />}
        {active && !row.retained && (arming === identity(row) ? <div className="kb-background-toolbar"><small>仅停止这条命令，不停止整个对话。</small>
          <button type="button" disabled={busy || needsRefresh} onClick={() => void stop(row)}>确认停止</button><button type="button" onClick={() => setArming(undefined)}>取消</button></div>
          : <button type="button" disabled={busy || needsRefresh} aria-label={`停止后台命令：${row.command}`} onClick={() => setArming(identity(row))}>停止命令</button>)}
      </div>)}
      {active && data?.nextCursor && <button type="button" disabled={busy || needsRefresh} onClick={() => void read(true)}>读取下一页</button>}
    </div>}
  </section>;
});
