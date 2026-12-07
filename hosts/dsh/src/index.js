/**
 * 接棒 —— 跨 Agent 会话同步插件（宿主半）。
 *
 * 能力：
 *   - 工具 handoff_list / handoff_read / handoff_import / handoff_push / handoff_resume；
 *   - 命令 `/handoff list|import|push|resume`；
 *   - 界面端口：同源 HTTP 路由 `POST /handoff/api/<method>`，供 src/client.js 的侧栏面板调用。
 *
 * 界面通道为什么走 webServer 路由：DSH 的 combo 客户端插件拿不到宿主句柄，而
 * `dynamicCordisRunner` 要求用户在页面上逐次审批、定义也不跨重启保留，都不适合常驻侧栏。
 * 官方 dsh-superagent 原型同样用 `ctx.webServer.register` + 同源检查提供面板 API，这里照搬。
 */
import manifest from '../package.json' with { type: 'json' }
import { createRegistry } from './ir.js'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute } from 'node:path'
import { render, ensureMarkers } from './render.js'
import * as qoderWrite from './adapters/qoder-write.js'
import * as codexWrite from './adapters/codex-write.js'
import * as claudeWrite from './adapters/claude-write.js'
import codex from './adapters/codex.js'
import qoder from './adapters/qoder.js'
import dsh, { readDshConversation } from './adapters/dsh.js'
import claude from './adapters/claude.js'
import hermes from './adapters/hermes.js'
import opencode from './adapters/opencode.js'
import openclaw from './adapters/openclaw.js'
import { HandoffSettings } from './settings.js'
import { HandoffBoard } from './board.js'
import { invalidateWalks } from './catalog.js'
import { dshKanbanFrameUrl } from './kanban.js'
import { advertisedScopes, resolveScopedSession, scopedResume } from './scoped-source.js'
import { HandoffTransfers } from './transfers.js'
import { isSessionUuid, matchesSessionFile } from './adapters/session-write.js'

export const name = 'handoff'
export const inject = ['tools', 'agents', 'sessionQuery', 'commands']

/** 界面可调的端口方法；与 src/client.js 的 METHODS 必须一致。 */
export const METHODS = ['list', 'read', 'import', 'push', 'resume', 'getSettings', 'setSettings', 'getBoard', 'setBoard', 'writeback', 'refresh', 'getKanban', 'getTransfers', 'receiveTransfer', 'receiveScopedTransfer', 'returnTransfer', 'verifyTransfer', 'resumeTransfer']

/** 路由前缀；客户端按 `${ROUTE}/api/<method>` 请求。 */
export const ROUTE = '/handoff'

/** 可读来源枚举（工具描述用，与 registry 一致）。 */
const SOURCE_IDS = 'codex | qoder | claude | hermes | opencode | openclaw | dsh'
/** 可写回目标枚举（与 WRITERS 一致）。 */
const WRITE_IDS = 'qoder | codex | claude'

/** 请求体上限（字节）。 */
const MAX_BODY_BYTES = 64 * 1024

const registry = createRegistry([codex, qoder, dsh, claude, hermes, opencode, openclaw])

/** 把会话压成几行摘要，供模型判断值不值得导。 */
function summarize(conv, limit = 8) {
  const lines = [`来源 ${conv.source} / ${conv.externalId}`, `目录 ${conv.projectDir ?? '(未知)'}`]
  if (conv.title) lines.push(`标题 ${conv.title}`)
  lines.push(`共 ${conv.turns.length} 条`)
  for (const turn of conv.turns.slice(-limit)) {
    const text = turn.blocks.filter(b => b.t === 'text').map(b => b.text).join(' ').replace(/\s+/g, ' ').trim()
    const tools = turn.blocks.filter(b => b.t === 'tool-call').map(b => b.name)
    const tail = [text.slice(0, 160), tools.length ? `[工具 ${[...new Set(tools)].join(',')}]` : ''].filter(Boolean).join(' ')
    if (tail) lines.push(`${turn.role}: ${tail}`)
  }
  return lines.join('\n')
}

/** 列会话（工具与端口共用）。 */
async function listSessions(args) {
  if (args?.source && !registry.get(args.source)) throw new Error(`未知来源 ${args.source}`)
  const sources = args?.source ? [registry.get(args.source)] : registry.all()
  const kw = args?.keyword?.toLowerCase()
  const rows = []
  for (const adapter of sources) {
    // 带关键字时多取一些候选，免得过滤后不够数
    for (const ref of await adapter.list({ limit: kw ? 2000 : (args?.limit ?? 200) })) {
      if (kw && !`${ref.path} ${ref.title ?? ''} ${ref.projectDir ?? ''}`.toLowerCase().includes(kw)) continue
      rows.push(ref)
    }
  }
  rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const top = rows.slice(0, args?.limit ?? 20)
  return {
    count: rows.length,
    rows: top.map(r => ({ source: r.source, id: r.externalId, at: r.updatedAt ?? null, dir: r.projectDir ?? null, title: r.title ?? null, lastRole: r.lastRole ?? null, exec: r.exec ?? false })),
  }
}

/**
 * 按 id 找一个会话。先在近处找，找不到再放宽，避免每次都全量扫。
 * @param adapter 适配器
 * @param id 外部 id
 */
async function findOne(adapter, id) {
  for (const limit of [50, 300]) {
    const hit = (await adapter.list({ limit })).find(r => r.externalId === id)
    if (hit) return hit
  }
  invalidateWalks(adapter.roots())
  const hit = (await adapter.list()).find(r => r.externalId === id)
  if (hit) return hit
  throw new Error(`找不到会话 ${id}`)
}

/** 生成续聊命令（不碰文件）。 */
async function resumeCommand(source, id) {
  const adapter = registry.get(source)
  if (!adapter?.resumeCommand) throw new Error(`${source} 不支持续聊命令`)
  const ref = await findOne(adapter, id)
  return { command: adapter.resumeCommand(id, ref.projectDir ?? process.cwd()) }
}

/** 读会话摘要（工具与端口共用）。 */
async function readSession(args) {
  const adapter = registry.get(args.source)
  if (!adapter) throw new Error(`未知来源 ${args.source}`)
  const ref = await findOne(adapter, args.id)
  const conv = await adapter.read(ref.path)
  return {
    turns: conv.turns.length,
    summary: summarize(conv, args.limit ?? 20),
    digests: conv.turns.slice(-(args.limit ?? 20)).map(t => ({
      role: t.role,
      text: t.blocks.filter(b => b.t === 'text').map(b => b.text).join(' ').slice(0, 400),
      tools: t.blocks.filter(b => b.t === 'tool-call').map(b => b.name),
    })),
  }
}

/**
 * `/handoff` 命令：不依赖界面也能列、导、推。
 * 用法 `/handoff list <来源> [关键字]`、`/handoff import <来源> <id>`、`/handoff push <会话> <目标>`
 * @param ctx 宿主上下文
 */
function installCommand(ctx) {
  ctx.commands.register({
    name: 'handoff',
    description: '跨 Agent 会话：list / import / push',
    handler: async (args) => {
      const [op, a, b] = String(args ?? '').trim().split(/\s+/)
      try {
        if (op === 'list') {
          const r = await listSessions({ source: a, keyword: b, limit: 20 })
          const line = x => `${x.source} ${x.id} ${x.title ?? ''}`
          return { kind: 'success', text: r.rows.length ? r.rows.map(line).join('\n') : '没有会话' }
        }
        if (op === 'import') {
          const r = await importSession(ctx, a, b)
          return { kind: 'success', text: `已导入 ${r.turns} 轮 → ${r.sessionId}` }
        }
        if (op === 'resume') {
          const r = await resumeCommand(a, b)
          return { kind: 'success', text: `在原项目目录执行：\n${r.command}` }
        }
        if (op === 'push') {
          const r = await pushTo(ctx, a, b)
          return { kind: 'success', text: `已写回 → ${r.path}` }
        }
        return { kind: 'error', text: '用法：/handoff list <来源> [关键字] | import <来源> <id> | resume <来源> <id> | push <会话> <目标>' }
      } catch (e) {
        return { kind: 'error', text: String(e?.message ?? e) }
      }
    },
  }, 'handoff command')
}

/**
 * 界面端口的业务分发。路由与测试共用。
 * @param ctx 宿主上下文
 * @param method 端口方法
 * @param args 参数（已解析的 JSON 对象或 null）
 * @param settings 接棒设置实例（getSettings/setSettings 用）
 * @param board 看板状态实例（getBoard/setBoard 用）
 * @returns {Promise<unknown>}
 */
export async function invoke(ctx, method, args, settings, board, transfers) {
  const a = args ?? {}
  switch (method) {
    case 'getTransfers': return transfers.list()
    case 'verifyTransfer': return transfers.verify(a.id, receipt => inspectTransfer(ctx, receipt))
    case 'resumeTransfer': return resumeTransfer(transfers, a.id, a.side)
    case 'receiveScopedTransfer':
    case 'receiveTransfer': {
      const scoped = method === 'receiveScopedTransfer'
      if (scoped ? typeof a.scope !== 'string' || !/^[0-9a-f]{64}$/.test(a.scope) : a.scope !== undefined) throw new Error('无效的来源目录')
      if (!registry.get(a.source) || typeof a.id !== 'string' || !a.id || a.id.length > 256) throw new Error('无效的来源会话')
      return transfers.receive(a.source, a.id, a.title,
        (_source, _id, prepared) => importPreparedSession(ctx, prepared), (source, id) => prepareTransferImport(source, id, a.scope), a.scope)
    }
    case 'returnTransfer': {
      const row = transfers.list().find(item => item.id === a.id)
      if (row && ctx.agents.get(row.hostSessionId)?.status === 'running') throw new Error('宿主仍在执行，请完成或停止后交棒')
      return transfers.giveBack(a.id, a.target, (_sessionId, _target, prepared) => prepared.write(),
        (sessionId, target) => preparePush(ctx, sessionId, target))
    }
    case 'getKanban': return { pluginVersion: manifest.version, scopedStores: advertisedScopes(), url: dshKanbanFrameUrl(settings.get().kanbanUrl, a.parentOrigin, a.tryDefault === true) }
    case 'list': return await listSessions(a)
    case 'read': return await readSession(a)
    case 'resume': return await resumeCommand(a.source, a.id)
    case 'import': {
      const r = await importSession(ctx, a.source, a.id)
      return { sessionId: r.sessionId, turns: r.turns }
    }
    case 'push': {
      const r = await pushTo(ctx, a.sessionId, a.target)
      return { path: r.path }
    }
    case 'writeback': return await writeback(a.source, a.id, a.target)
    case 'getSettings': return settings.get()
    case 'setSettings': return settings.set(a)
    case 'getBoard': return board.get()
    case 'setBoard': {
      if (a.lane !== undefined) board.setLane(a.key, a.lane)
      if (a.disposition !== undefined) board.setDisposition(a.key, a.disposition)
      if (a.name !== undefined) board.setName(a.key, a.name)
      return board.get()
    }
    case 'refresh': invalidateWalks(); return { ok: true }
    default: throw new Error(`接棒：未知端口方法 ${method}`)
  }
}

/**
 * 把任意来源的会话回传到目标 Agent（含回传原 agent）。读来源会话 IR，
 * 用目标写入器落盘；不经过 DSH，不改动来源文件。
 * @param source 来源（registry 任一可读源）
 * @param id 来源会话 externalId
 * @param target 目标写入器（qoder|codex|claude）
 */
async function writeback(source, id, target) {
  const adapter = registry.get(source)
  if (!adapter) throw new Error(`未知来源 ${source}`)
  const writer = WRITERS[target]
  if (!writer) throw new Error(`不支持的写回目标 ${target}`)
  const ref = await findOne(adapter, id)
  const conv = await adapter.read(ref.path)
  const out = await writer.write(conv)
  return { path: out.path, turns: conv.turns.length }
}

/** 读完整请求体并解析 JSON；超限或非 JSON 抛错。空体返回 null。 */
async function readJsonBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > MAX_BODY_BYTES) throw new Error(`请求体超过 ${MAX_BODY_BYTES} 字节`)
    chunks.push(bytes)
  }
  if (size === 0) return null
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * 同源检查：只接受本机 Host、带自定义请求头、且 Origin（若有）与 Host 一致的请求。
 * 自定义头让跨站表单与简单请求无法命中本路由（浏览器会先做预检）。
 * @param req 原始请求
 * @param port Web 服务器端口
 */
export function sameOrigin(req, port) {
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  if (req.headers['x-handoff-request'] !== '1') return false
  return req.headers.origin === undefined || req.headers.origin === `http://${host}`
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(value))
}

/**
 * 路由处理：`POST /handoff/api/<method>`，体为 JSON 参数。导出给测试直接调用。
 * @param ctx 宿主上下文
 * @param port Web 服务器端口
 * @param settings 接棒设置实例
 * @param board 看板状态实例
 */
export function routeHandler(ctx, port, settings, board, transfers) {
  const prefix = `${ROUTE}/api/`
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith(prefix)) { res.writeHead(404); res.end(); return }
    if (!sameOrigin(req, port)) { sendJson(res, 403, { ok: false, error: '需要同源的接棒请求' }); return }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
    const method = url.pathname.slice(prefix.length)
    if (!METHODS.includes(method)) { sendJson(res, 404, { ok: false, error: `未知端口方法 ${method}` }); return }
    try {
      const args = await readJsonBody(req)
      sendJson(res, 200, { ok: true, result: await invoke(ctx, method, args, settings, board, transfers) })
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String(e?.message ?? e),
        ...(e?.code === 'handoff-source-read-failed' ? { code: e.code } : {}),
      })
    }
  }
}

/**
 * 等到 Host 的 Web 服务器就绪再挂路由；没有 webServer 的 profile（headless、sdk）
 * 永远等不到，工具与命令不受影响。注册经 effect 管理，插件卸载时随之撤销。
 * @param ctx 宿主上下文
 * @param settings 接棒设置实例
 * @param board 看板状态实例
 */
function installRoute(ctx, settings, board, transfers) {
  ctx.inject(['webServer'], child => {
    child.effect(() => child.webServer.register({
      kind: 'prefix',
      path: ROUTE,
      handler: routeHandler(child, child.webServer.port, settings, board, transfers),
    }), 'handoff route')
  })
}

/**
 * 自动与定时交棒。自动：每个正常完成的回合后 debounce 推送该会话；
 * 定时：每分钟 tick，按设置间隔推送最近活跃会话。两者默认关闭，
 * 失败只记日志，绝不把异常抛回会话事件循环。
 * @param ctx 宿主上下文
 * @param settings 接棒设置实例
 */
function installAutoHandoff(ctx, settings) {
  const pending = new Map()
  let lastSession
  let lastPush = 0
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') lastSession = session.id
    if (event.type !== 'turn/end' || event.data?.reason?.kind !== 'completed') return
    if (!settings.get().autoHandoff) return
    const sid = session.id
    clearTimeout(pending.get(sid))
    // 回合刚结束日志可能尚未落盘，稍等再读再推
    pending.set(sid, setTimeout(() => {
      pending.delete(sid)
      pushTargets(ctx, sid, settings)
    }, 1500))
  })
  ctx.effect(() => {
    const timer = setInterval(() => {
      const s = settings.get()
      if (!s.scheduledHandoff || !lastSession) return
      const now = Date.now()
      if (now - lastPush < Math.max(1, s.intervalMinutes) * 60000) return
      lastPush = now
      pushTargets(ctx, lastSession, settings)
    }, 60000)
    return () => {
      clearInterval(timer)
      for (const t of pending.values()) clearTimeout(t)
      pending.clear()
    }
  }, 'handoff auto/scheduled handoff')
}

/** 向设置的目标逐个交棒；单个失败不影响其余。 */
function pushTargets(ctx, sessionId, settings) {
  for (const target of settings.targets()) {
    pushTo(ctx, sessionId, target).catch(e => console.error(`接棒交棒失败 ${target}: ${e?.message ?? e}`))
  }
}

export function apply(ctx) {
  const settings = new HandoffSettings()
  const board = new HandoffBoard()
  installCommand(ctx)
  installRoute(ctx, settings, board, new HandoffTransfers())
  installAutoHandoff(ctx, settings)
  ctx.tools.register({
    name: 'handoff_list',
    description: 'List sessions available in other agents (Codex / Qoder / Claude Code / Hermes / OpenCode / OpenClaw / DSH). Filter by source and keyword.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'only this source: ' + SOURCE_IDS },
        keyword: { type: 'string', description: 'match path or title' },
        limit: { type: 'number', description: 'max rows, default 20' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    execute: async args => {
      const r = await listSessions(args)
      const line = x => [x.source, x.id, x.at ? new Date(x.at).toISOString().slice(0, 16) : '', x.dir ?? '', x.title ?? ''].join('\t')
      const text = r.rows.length ? r.rows.map(line).join('\n') : '(没有匹配的会话)'
      return { text: '共 ' + r.count + ' 条，前 ' + r.rows.length + ' 条：\n' + text, count: r.count }
    },
  })

  ctx.tools.register({
    name: 'handoff_resume',
    description: 'Get a ready-to-run shell command that resumes a session inside its own agent (conservative: no file rewriting).',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: SOURCE_IDS },
        id: { type: 'string', description: 'externalId from handoff_list' },
      },
      required: ['source', 'id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    execute: async args => {
      try {
        const r = await resumeCommand(args.source, args.id)
        return { text: `在原项目目录执行：\n${r.command}`, command: r.command }
      } catch (e) {
        return { text: `失败：${e.message}` }
      }
    },
  })

  ctx.tools.register({
    name: 'handoff_import',
    description: 'Import one session from another agent into DSH as a new session you can continue.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: SOURCE_IDS },
        id: { type: 'string', description: 'externalId from handoff_list' },
      },
      required: ['source', 'id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    execute: async args => {
      try {
        const r = await importSession(ctx, args.source, args.id)
        return { text: `已导入 ${r.turns} 轮 / ${r.events} 事件 → ${r.sessionId}（目录 ${r.cwd}）。在会话列表打开即可继续。`, sessionId: r.sessionId }
      } catch (e) {
        return { text: `导入失败：${e.message}` }
      }
    },
  })

  ctx.tools.register({
    name: 'handoff_push',
    description: 'Write a DSH session back into another agent (qoder | codex | claude) so that agent can resume it.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'DSH session id to push' },
        target: { type: 'string', description: WRITE_IDS },
      },
      required: ['sessionId', 'target'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    execute: async args => {
      try {
        const r = await pushTo(ctx, args.sessionId, args.target)
        return { text: `已写回 ${r.turns} 轮 → ${r.path}\n在 ${args.target} 中用 resume ${r.sessionId} 继续。`, path: r.path, externalId: r.sessionId }
      } catch (e) {
        return { text: `写回失败：${e.message}` }
      }
    },
  })

  ctx.tools.register({
    name: 'handoff_read',
    description: 'Read one session from another agent and return a readable digest.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: SOURCE_IDS },
        id: { type: 'string', description: 'externalId from handoff_list' },
        limit: { type: 'number', description: 'max turns to show, default 20' },
      },
      required: ['source', 'id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    execute: async args => {
      try {
        const r = await readSession(args)
        return { text: r.summary, turns: r.turns }
      } catch (e) {
        return { text: e.message }
      }
    },
  })
}

/**
 * 把一条外部会话导入成 DSH 会话，返回新 id。
 * @param ctx 宿主上下文
 * @param source 来源
 * @param id 外部会话 id
 */
export async function importSession(ctx, source, id) {
  return importPreparedSession(ctx, await prepareImport(source, id))
}

/** Read and render the source before entering the durable host-write boundary. */
async function prepareImport(source, id, scope) {
  const scoped = scope && resolveScopedSession(source, id, scope)
  const adapter = scoped?.adapter ?? registry.get(source)
  if (!adapter) throw new Error(`未知来源 ${source}`)
  const ref = scoped || await findOne(adapter, id)
  const conv = await adapter.read(ref.path)
  if (scoped && (conv.externalId !== id || !conv.turns.length || (source === 'codex' && conv.nativeId !== id))) throw new Error('未能核实来源会话及其正文')
  const events = ensureMarkers(render(conv))
  return { events, cwd: conv.projectDir ?? process.cwd(), turns: conv.turns.length }
}

const messageId = event => event.data?.message?.id ?? (event.type === 'user/message' ? event.data?.id : undefined)
const hashIds = ids => createHash('sha256').update(JSON.stringify(ids)).digest('hex')

async function prepareTransferImport(source, id, scope) {
  const prepared = await prepareImport(source, id, scope)
  const sessionId = `session-${randomUUID()}`
  const ids = prepared.events.map(messageId).filter(Boolean)
  const turn = prepared.events.at(-1)?.data?.turn
  return { ...prepared, sessionId, receipt: { sessionId, turns: prepared.turns, count: ids.length, hash: hashIds(ids), turn } }
}

async function importPreparedSession(ctx, { events, cwd, turns, sessionId = `session-${randomUUID()}` }) {
  await ctx.agents.create({
    sessionId,
    seed: events,
    meta: { cwd },
    agentOptions: {},
  })
  return { sessionId, turns, events: events.length, cwd }
}

const WRITERS = { qoder: qoderWrite, codex: codexWrite, claude: claudeWrite }

/**
 * 把一条 DSH 会话写回目标 Agent。
 * @param ctx 宿主上下文
 * @param sessionId DSH 会话
 * @param target 目标来源
 */
export async function pushTo(ctx, sessionId, target) {
  return (await preparePush(ctx, sessionId, target)).write()
}

async function preparePush(ctx, sessionId, target) {
  const writer = Object.hasOwn(WRITERS, target) && WRITERS[target]
  if (!writer) throw new Error(`不支持的写回目标 ${target}`)
  const { session, events } = await ctx.sessionQuery.readSession(sessionId)
  const conv = await readDshConversation(session, events)
  const prepared = await writer.prepare(conv)
  return {
    receipt: { ...prepared.receipt, turns: conv.turns.length },
    async write() { return { ...await prepared.write(), turns: conv.turns.length, readEvents: events.length } },
  }
}

async function inspectTransfer(ctx, receipt) {
  const sessionId = receipt.sessionId
  if (receipt.kind === 'receive' && typeof sessionId === 'string' && sessionId.startsWith('session-')
    && isSessionUuid(sessionId.slice('session-'.length)) && Number.isSafeInteger(receipt.count)
    && receipt.count > 0 && Number.isInteger(receipt.turn)) {
    // Query the current host's persisted session directly, never the title or the recent list.
    let snapshot
    try { snapshot = await ctx.sessionQuery.readSession(sessionId) }
    catch { return null }
    if (snapshot?.session?.id !== sessionId || !Array.isArray(snapshot.events)) return null
    const ids = []
    for (const event of snapshot.events) {
      const id = messageId(event)
      if (id) ids.push(id)
      if (ids.length > receipt.count) break
      if (ids.length === receipt.count && event.type === 'turn/end' && event.data?.turn === receipt.turn
        && hashIds(ids) === receipt.hash) {
        return { status: 'received', hostSessionId: sessionId, turns: receipt.turns }
      }
    }
  }
  if (receipt.kind === 'return' && Object.hasOwn(WRITERS, receipt.target)) {
    const [root] = registry.get(receipt.target).roots()
    if (await matchesSessionFile(receipt, root)) {
      const { target, sessionId, path, turns } = receipt
      return { status: 'returned', returned: { target, sessionId, path, turns } }
    }
  }
  return null
}

async function resumeTransfer(transfers, id, side) {
  const row = transfers.list().find(item => item.id === id)
  if (!row) throw new Error('找不到交接记录')
  const session = side === 'source' ? { source: row.source, id: row.sourceId }
    : side === 'returned' && row.status !== 'unconfirmed' && row.returned
      ? { source: row.returned.target, id: row.returned.sessionId } : null
  if (!session) throw new Error('此记录没有可续聊的会话')
  const { source, id: sessionId } = session
  const valid = source === 'opencode' ? typeof sessionId === 'string' && /^ses_[a-zA-Z0-9_-]{1,250}$/.test(sessionId)
    : Object.hasOwn(WRITERS, source) && isSessionUuid(sessionId)
  if (!valid) throw new Error('此会话没有可用的续聊命令')
  const adapter = registry.get(source)
  const scoped = side === 'source' && row.scope !== undefined ? resolveScopedSession(source, sessionId, row.scope) : null
  const ref = scoped ?? await findOne(adapter, sessionId)
  if (typeof ref.projectDir !== 'string' || !isAbsolute(ref.projectDir) || /[\r\n\0]/.test(ref.projectDir)) throw new Error('无法确认会话的项目目录')
  if (source === 'codex' || source === 'opencode') {
    const store = scoped?.store ?? (source === 'codex' ? dirname(adapter.roots()[0]) : ref.path.slice(0, ref.path.lastIndexOf('#')))
    return { command: scopedResume(source, sessionId, ref.projectDir, store) }
  }
  return { command: adapter.resumeCommand(sessionId, ref.projectDir) }
}
