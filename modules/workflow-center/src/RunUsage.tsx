import type { NativeRateLimits, NativeRateLimitWindow, NativeUsage } from "./run-stream-model";

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const exact = new Intl.NumberFormat("en-US");
const price = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });
const scopes = { thread: "会话累计", turn: "本轮合计", request: "最近请求" };
const segmentStatus = { completed: "已完成", failed: "失败", cancelled: "已停止" };
const tokens = (value: number | undefined) => value === undefined ? "—" : exact.format(value);

function windowLabel(minutes: number | undefined, fallback: string) {
  if (!minutes) return fallback;
  if (minutes % 1440 === 0) return `${minutes / 1440}天窗口`;
  if (minutes % 60 === 0) return `${minutes / 60}小时窗口`;
  return `${minutes}分钟窗口`;
}
const snapshotTime = (seconds: number) => new Date(seconds * 1000).toLocaleString();
function LimitWindow({ window, label }: { window?: NativeRateLimitWindow; label: string }) {
  if (!window) return null;
  return <div><dt>{windowLabel(window.windowDurationMins, label)}</dt><dd>已用 {window.usedPercent}%
    {window.resetsAt !== undefined && <span> · CLI 报告重置 {snapshotTime(window.resetsAt)}</span>}</dd></div>;
}
export function RunRateLimits({ limits }: { limits?: NativeRateLimits[] }) {
  if (!limits?.length) return null;
  return <details className="kb-run-usage kb-run-limits" aria-label="CLI 额度快照">
    <summary><span>CLI 额度快照</span><span className="kb-usage-more">账户级 · {limits.length} 项</span></summary>
    {limits.map(row => <section key={row.id}>
      <p>{row.name || row.id} · 观测 {snapshotTime(row.observedAt)}</p>
      <dl><LimitWindow window={row.primary} label="主窗口" /><LimitWindow window={row.secondary} label="次窗口" /></dl>
    </section>)}
    <p>Codex 账户级快照，不是本任务用量；仅展示 CLI 报告，未主动刷新。重置时间不代表额度已恢复，不自动重试。</p>
  </details>;
}

export function RunUsage({ usage, snapshot }: { usage?: NativeUsage; snapshot?: { observedAt: number; stale: boolean } }) {
  if (!usage || !usage.segments?.length && ![usage.inputTokens, usage.outputTokens, usage.totalTokens, usage.contextTokens, usage.contextRatio, usage.costUsd].some(value => value !== undefined)) return null;
  const nativeRatio = usage.source === "qoder" ? usage.contextRatio : undefined;
  const percent = nativeRatio !== undefined ? Math.round(nativeRatio * 1000) / 10
    : usage.contextTokens !== undefined && usage.contextWindow ? Math.round(usage.contextTokens / usage.contextWindow * 1000) / 10 : undefined;
  const scope = usage.segments?.length ? usage.pending ? "已结束请求合计" : "本次执行合计" : scopes[usage.scope];
  const unpriced = usage.source === "opencode" && usage.costUsd === 0;
  const estimatedContext = usage.source === "hermes";
  const rows: [string, number | undefined][] = [[`${scope} Token`, usage.totalTokens], ["输入（含缓存）", usage.inputTokens],
    ["其中缓存读取", usage.cachedInputTokens], ["其中缓存写入", usage.cacheWriteInputTokens],
    ["输出（含推理）", usage.outputTokens], ["其中推理", usage.reasoningOutputTokens],
    [estimatedContext ? "估算上下文占用" : "最近请求（含回复）", usage.contextTokens], ["CLI 报告上下文窗口", usage.contextWindow]];
  return <details className="kb-run-usage" aria-label="原生用量" data-high-context={percent !== undefined && percent >= 80 ? "true" : undefined}>
    <summary>
      {nativeRatio !== undefined && <span title="Qoder 原生报告的上下文占用比例；不反推 Token 数或窗口大小">原生上下文 {percent}%</span>}
      {usage.contextTokens !== undefined && <span title={`${exact.format(usage.contextTokens)}${usage.contextWindow ? " / " + exact.format(usage.contextWindow) : ""} tokens`}>{estimatedContext ? "估算上下文" : "最近请求"} {percent !== undefined ? `${percent}%` : `${compact.format(usage.contextTokens)} tokens`}</span>}
      {(usage.inputTokens !== undefined || usage.outputTokens !== undefined) && <span>{scope}{usage.inputTokens !== undefined ? ` ↑${compact.format(usage.inputTokens)}` : ""}{usage.outputTokens !== undefined ? ` ↓${compact.format(usage.outputTokens)}` : ""}</span>}
      {usage.costUsd !== undefined && <span>{unpriced ? "CLI费用待核价" : `CLI${usage.costScope === "thread" ? "会话累计" : ""}估算 US$${price.format(usage.costUsd)}`}</span>}
      <span className="kb-usage-more">用量详情</span>
      {snapshot?.stale && <span className="kb-usage-more">快照待更新</span>}
    </summary>
    {snapshot && <p>看板收到快照：{new Date(snapshot.observedAt).toLocaleString()}。{snapshot.stale ? "尚未收到新的用量快照，当前数值可能已变化。" : "仅展示最近收到的数据，不代表本轮最终用量。"}</p>}
    <dl>{rows.filter(([, value]) => value !== undefined).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{exact.format(value!)}</dd></div>)}</dl>
    {!!usage.segments?.length && <details aria-label="逐条需求用量"><summary>逐条需求 · {usage.segments.length} 条已返回结果</summary>
      <dl>{usage.segments.map((segment, index) => <div key={segment.id}>
        <dt>{index === 0 ? "首次需求" : `补充 ${index}`} · {segmentStatus[segment.status]}</dt>
        <dd>输入 {tokens(segment.inputTokens)} · 输出 {tokens(segment.outputTokens)} · 合计 {tokens(segment.totalTokens)}</dd>
      </div>)}</dl><p>按本次执行的每条需求单独统计；— 表示 CLI 未报告，合计不补零。</p></details>}
    {usage.pending && <p>当前需求尚未返回最终用量，执行合计暂不含当前需求。</p>}
    {usage.scope === "thread" && <p>会话累计包含接入前历史，不是本轮消耗；不同快照的累计值不可相加。</p>}
    {usage.costScope === "thread" && <p>费用为原生会话累计，含接入前历史；不同轮次显示的累计值不可相加，也不等于本次执行费用。</p>}
    {estimatedContext ? <p>Hermes 估算的上下文占用，包含历史和工具等，不是实际计费 Token；不含未发送草稿。</p>
      : <p>来自 {({ codex: "Codex", claude: "Claude", opencode: "OpenCode", hermes: "Hermes", qoder: "Qoder" })[usage.source]}；输入、输出已含各自子项，不重复相加。最近请求不含未发送草稿。{usage.source === "qoder" ? "当前仅展示最近主请求，不是整轮或会话累计；费用暂未接入。" : usage.costUsd !== undefined ? "费用为 CLI 估算，非实际账单。" : "CLI 未报告费用。"}</p>}
    {unpriced && <p>OpenCode 原始费用为 0，当前服务定价未确认，不代表免费。</p>}
    {percent !== undefined && percent >= 80 && <p className="kb-usage-warning">{usage.source === "qoder" ? "上下文较满，可在原工具整理上下文，或在看板准备交接后新建会话。" : "上下文较满，可在本轮结束后整理上下文。"}</p>}
  </details>;
}
