/**
 * 看板客户端自审：进度推导 helper、卡片/列/对话框渲染、call 同源通道。
 * 用 fake-react 展开组件树断言用户可见结构。
 *
 * 用法：node tools/boardpagetest.mjs
 */
import fakeReact from './fake-react.mjs'

const queued = []
const fetched = []
globalThis.window = globalThis
globalThis.__ModuleLoader__ = { mode: 'ESM', load: e => queued.push(e) }
globalThis.fetch = async (url, init) => {
  fetched.push({ url, init })
  return { ok: true, status: 200, json: async () => ({ ok: true, result: { count: 1, rows: [], turns: 3, digests: [], sessionId: 'x', path: '/p' } }) }
}
const ctx = { uiWorkspace: { openSession: () => {} }, slots: { inject: (s, f) => { const o = f(); return typeof o === 'function' ? o : () => {} }, register: () => () => {} } }

let fail = 0
const ok = (l, c, x = '') => { console.log(`${c ? '✓' : '✗'} ${l}${x ? ' ' + x : ''}`); if (!c) fail++ }

await import('../src/client.js?x=' + Date.now())
const E = queued.find(e => e?.id === '@handoff/session-sync').factory(s => { if (s === 'react') return fakeReact; throw new Error(s) })
E.apply(ctx)

function expand(el) {
  if (el == null) return []
  if (typeof el === 'string' || typeof el === 'number') return [String(el)]
  if (Array.isArray(el)) return el.flatMap(expand)
  if (typeof el !== 'object') return []
  if (typeof el.type === 'function') return expand(el.type(el.props || {}))
  const k = el.kids ?? (el.props && el.props.children)
  const kids = k == null ? [] : (Array.isArray(k) ? k : [k])
  return [{ type: el.type, props: el.props }, ...kids.flatMap(expand)]
}
const texts = el => expand(el).filter(x => typeof x === 'string')
const nodes = el => expand(el).filter(x => typeof x === 'object')
const noop = () => {}
const DAY = 86400000
const now = Date.now()

// helper
ok('仅近期活跃不冒充运行中', E.defaultLane({ at: now }) === 'incomplete')
ok('明确运行状态才进行中', E.defaultLane({ at: now, status: 'running' }) === 'running')
ok('等待继续近期未完成', E.defaultLane({ at: now - 5 * 3600000, lastRole: 'user' }) === 'incomplete')
ok('陈旧待办', E.defaultLane({ at: now - 8 * DAY, lastRole: 'user' }) === 'todo')
ok('agent 收尾近期待确认', E.defaultLane({ at: now - 5 * 3600000, lastRole: 'assistant' }) === 'review')
ok('远期助手回复仍需人工确认', E.defaultLane({ at: now - 8 * DAY, lastRole: 'assistant' }) === 'review')
ok('手动 lane 覆盖默认', E.laneOf({ source: 'codex', id: 'a', at: now - 8 * DAY }, { lanes: { 'codex:a': 'done' } }) === 'done')
ok('陈旧判定', E.isStale({ source: 'codex', id: 'a', at: now - 8 * DAY }, { lanes: {} }) === true)
ok('已完成不算陈旧', E.isStale({ source: 'codex', id: 'a', at: now - 8 * DAY }, { lanes: { 'codex:a': 'done' } }) === false)
ok('项目名取目录末段', E.projectOf('/workspace/接棒') === '接棒')
ok('相对时间刚刚', E.relTime(now) === '刚刚')

const board = { lanes: {}, disposition: {} }
const s1 = { source: 'codex', id: 'a', title: '会话甲', dir: '/tmp/proj', at: now }
const s2 = { source: 'qoder', id: 'b', title: '会话乙', dir: '/tmp/proj', at: now }

// Card
const card = E.Card({ s: s1, board, onOpen: noop, onDragStart: noop, onDragEnd: noop, dragging: false })
const ct = texts(card)
ok('卡片含标题', ct.includes('会话甲'))
ok('卡片含来源徽章', ct.includes('Codex'))
ok('卡片含项目', ct.includes('proj'))
ok('卡片可拖拽', nodes(card).some(n => n.props && n.props.draggable === true))

// 重复折叠
const dup = [
  { source: 'codex', id: 'a', title: '相同标题', dir: '/tmp/p', at: now },
  { source: 'codex', id: 'b', title: '相同标题', dir: '/tmp/p', at: now },
  { source: 'codex', id: 'c', title: '另一标题', dir: '/tmp/p', at: now },
]
const groups = E.groupStacks(dup)
ok('groupStacks 同名归一组', groups.length === 2 && groups[0].items.length === 2)
const stack = E.CardStack({ group: groups[0], board, onOpen: noop, onDragStart: noop, onDragEnd: noop, dragKey: null })
const stt = texts(stack)
ok('叠摞显示 ×N 徽标', stt.includes('×2'))
ok('叠摞含标题', stt.includes('相同标题'))
const single = E.CardStack({ group: groups[1], board, onOpen: noop, onDragStart: noop, onDragEnd: noop, dragKey: null })
ok('单会话直渲卡片不叠摞', texts(single).includes('另一标题') && !texts(single).some(x => x.startsWith('×')))

// 自定义命名 + exec 徽章
ok('displayName 自定义名优先', E.displayName({ source: 'codex', id: 'a', title: '原标题' }, { names: { 'codex:a': '我的命名' } }) === '我的命名')
ok('displayName 无自定义回退标题', E.displayName({ source: 'codex', id: 'a', title: '原标题' }, { names: {} }) === '原标题')
const execCard = E.Card({ s: { source: 'codex', id: 'e', title: '自动任务', dir: '/tmp/p', at: now, exec: true }, board, onOpen: noop, onDragStart: noop, onDragEnd: noop, dragging: false })
ok('exec 会话显示自动徽章', texts(execCard).includes('自动'))
const namedStacks = E.groupStacks([{ source: 'codex', id: 'a', title: 't1', dir: '/p', at: now }, { source: 'codex', id: 'b', title: 't2', dir: '/p', at: now }], { names: { 'codex:a': '同名', 'codex:b': '同名' } })
ok('自定义同名归一摞', namedStacks.length === 1 && namedStacks[0].items.length === 2)

// Column
const col = E.Column({ lane: E.LANES[2], sessions: [s1, s2], board, onOpen: noop, onDrop: noop, dragKey: null, onDragStart: noop, onDragEnd: noop })
const colt = texts(col)
ok('列含进度标题', colt.includes('进行中'))
ok('列含计数', colt.includes('2'))
ok('列含两张卡片', colt.includes('会话甲') && colt.includes('会话乙'))

// Swimlane（项目 × 进度矩阵）
ok('项目色稳定且为主题变量', E.projectColor('proj') === E.projectColor('proj') && /^var\(--ho-p\d\)$/.test(E.projectColor('proj')))
const swim = E.Swimlane({ project: 'proj', dir: '/tmp/proj', sessions: [s1, s2], board, onOpen: noop, onDrop: noop, dragKey: null, onDragStart: noop, onDragEnd: noop })
const st = texts(swim)
ok('泳道含项目名', st.includes('proj'))
ok('泳道含五进度列', E.LANES.every(l => st.includes(l.title)))
ok('泳道含卡片', st.includes('会话甲') && st.includes('会话乙'))
ok('泳道恰五列单元', nodes(swim).filter(n => n.props && n.props.className === 'ho-swimcol').length === 5)

// SessionDialog（codex 来源）
const dlg = E.SessionDialog({ s: s1, board, call: E.call, ctx, onClose: noop, onBoard: noop })
const dt = texts(dlg)
ok('对话框含原端续聊命令', dt.includes('原端续聊命令'))
ok('对话框含接棒到 DSH', dt.includes('接棒到 DSH'))
ok('对话框含交棒回 Codex', dt.includes('交棒回 Codex'))
ok('对话框含进度选择', nodes(dlg).some(n => n.type === 'select'))
ok('对话框非全屏 fixed  scrim', nodes(dlg).some(n => n.props && n.props.className === 'ho-scrim'))

// dsh 来源对话框：交棒目标可选
const dlgDsh = E.SessionDialog({ s: { source: 'dsh', id: 'c', title: '本机会话', dir: '/tmp', at: now }, board, call: E.call, ctx, onClose: noop, onBoard: noop })
const ddt = texts(dlgDsh)
ok('dsh 对话框含交棒到 Qoder', ddt.includes('交棒到 Qoder'))
ok('dsh 对话框无接棒按钮', !ddt.includes('接棒到 DSH'))

// call 通道
fetched.length = 0
await E.call('list', { source: 'codex' })
ok('call 走 /handoff/api/list', fetched.length === 1 && fetched[0].url.endsWith('/handoff/api/list'))
ok('call 带同源请求头', fetched[0].init.headers['x-handoff-request'] === '1' && fetched[0].init.method === 'POST')

console.log(`\n失败 ${fail}`)
process.exit(fail ? 1 : 0)
