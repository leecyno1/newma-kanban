/**
 * 界面：侧边栏上方一个「接棒 handoff」普通插件导航行（描边接力 logo），
 * 点击进入主内容区的跨 Agent 会话矩阵看板——按项目进度分列展示所有 agent 的会话，
 * 紧凑卡片 + 状态色 + 来源徽章；历史对话框提供原端续聊命令、接棒（导入 DSH）、
 * 交棒（回传原 agent）。另在 Plugins 设置区提供自动/定时交棒设置页。
 *
 * combo 装载：外面套着 `__ModuleLoader__.load({ id, factory })`，打包器剥掉顶层
 * export/import，React 走 require，常量全放 factory 里。
 * 宿主通道：同源 `fetch('/handoff/api/<method>')`，由 src/index.js 在 Host Web 服务器提供。
 */
window.__ModuleLoader__.load({
  id: `@handoff/session-sync`,
  factory: (require) => {
    const React = require('react')
// BEGIN shared Newma Agent panel
// Packed inside each DSH client factory by scripts/sync-dsh-agent-panel.mjs.
function createNewmaAgentPanel(React, slot, label, frameTitle) {
  const h = React.createElement
  const protocol = 'newma.page-quote.v1'
  function ChatView(props) { return props.renderSlot('conversation.session', { view: 'chat' }) }

  function Quote({ sessionId, inputActions, page, getFrameOrigin }) {
    const pending = React.useRef(null)
    const [note, setNote] = React.useState('')
    React.useLayoutEffect(() => {
      // The renderer remounts strict Session slots on identity changes.
      function receive(event) {
        const request = pending.current
        if (!request || event.origin !== request.origin || event.source !== request.frame.contentWindow ||
          event.data?.protocol !== protocol || event.data.requestId !== request.id || event.data.type !== 'result') return
        clearTimeout(request.timer)
        pending.current = null
        if (!page.current?.contains(request.frame) || !request.frame.getClientRects().length || request.frame.hidden ||
          request.frame.closest('[hidden]') || getFrameOrigin(request.frame) !== request.origin) return
        const text = event.data.text
        if (typeof text !== 'string' || !text.trim() || text.length > 3500) { setNote('当前页面没有可引用的已选内容。'); return }
        setNote(inputActions.insertQuote(text) ? '已加入当前草稿，可在发送前移除。' : '当前输入框无法插入引用，请稍后重试。')
      }
      window.addEventListener('message', receive)
      return () => {
        window.removeEventListener('message', receive)
        clearTimeout(pending.current?.timer)
        pending.current = null
      }
    }, [sessionId, page, inputActions, getFrameOrigin])
    function quote() {
      clearTimeout(pending.current?.timer)
      pending.current = null
      const frame = Array.from(page.current?.querySelectorAll('iframe') || []).find(f =>
        f.title === frameTitle && f.getClientRects().length && !f.closest('[hidden]'))
      const origin = frame && getFrameOrigin(frame)
      if (!origin || !frame.contentWindow) { setNote('请先打开已连接的业务页面。'); return }
      const id = crypto.randomUUID()
      const timer = setTimeout(() => {
        if (pending.current?.id === id) { pending.current = null; setNote('业务页未响应，请检查连接和运行包版本。') }
      }, 3000)
      pending.current = { id, frame, origin, timer }
      setNote('正在读取当前选择…')
      frame.contentWindow.postMessage({ protocol, type: 'request', requestId: id }, origin)
    }
    return h('div', null, h('button', { type: 'button', onClick: quote }, '引用当前' + label + '到草稿'),
      h('span', { role: 'status' }, note))
  }
  function Conversation({ sessionId, useSession, useConversation, useSessions, renderFactorySlot, inputActions, page, getFrameOrigin }) {
    const session = useSession(s => s)
    const conversation = useConversation(s => s)
    const summaryBlank = useSessions(s => s.byId[sessionId]?.blank)
    const active = conversation.activeTargets.size > 0 || (!session.blank && !session.awaitingFirstTurn) || session.running
    const blank = !active && !session.promptAttempted
    const hero = blank && (session.openState === 'open' || summaryBlank === true)
    const phase = hero ? 'hero' : blank && session.openState === 'loading' ? 'settling' : 'active'
    return h('div', { style: { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' } },
      h(Quote, { sessionId, inputActions, page, getFrameOrigin }),
      h('div', { style: { flex: 1, minHeight: 0, position: 'relative' } },
        renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero }, { slots: { views: ChatView } })))
  }
  function Panel({ SessionProvider, renderSlot, children, getFrameOrigin }) {
    const page = React.useRef(null)
    const [open, setOpen] = React.useState(false)
    return h('div', { style: { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' } },
      h('style', null, '@media(max-width:760px){.newma-agent-side{position:absolute!important;inset:0!important;width:100%!important;z-index:2;background:var(--dsw-alias-bg-base,Canvas)}}'),
      h('div', null, h('button', { type: 'button', 'aria-expanded': open, onClick: () => setOpen(!open) }, open ? '收起宿主 Agent' : '打开宿主 Agent')),
      h('div', { style: { flex: 1, minHeight: 0, display: 'flex' } },
        h('div', { ref: page, style: { flex: 1, minWidth: 0, minHeight: 0, overflow: 'auto' } }, children),
        open && h('aside', { className: 'newma-agent-side', 'aria-label': '宿主 Agent', style: { width: '42%', minHeight: 0, display: 'flex', flexDirection: 'column' } },
          h('div', null, h('button', { type: 'button', onClick: () => setOpen(false) }, '返回业务页')),
          h(SessionProvider, { empty: () => h('p', null, '请先在 DSH 选择一个会话，再返回此页面。') },
            renderSlot(slot, { page, getFrameOrigin })))))
  }
  function registerBusinessTab(ctx, id, title, getFrameOrigin, renderBusiness) {
    // The sidebar service is optional. Hosts without it retain the main panel.
    const binding = ctx.inject?.(['sidebarRightTabs'], scope => {
      scope.effect(() => scope.sidebarRightTabs.register({
        id, kind: id, keepMounted: true, title: () => title,
        guide: [{ id, title: () => title, order: 60 }],
      }))
      scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
        name: 'sidebar.right.pane.tab', key: id,
      }, function BusinessTab(props) {
        const page = React.useRef(null)
        return h('section', { ref: page, style: { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' } },
          h(Quote, { key: props.sessionId, sessionId: props.sessionId, page, getFrameOrigin, inputActions: props.inputActions }),
          h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto' } }, renderBusiness(props)))
      }))
    })
    return binding?.dispose
  }
  return { Panel, Conversation, registerBusinessTab, children: { [slot]: { kind: 'single', scope: 'session' } } }
}
// END shared Newma Agent panel


  const ROUTE = '/handoff'
  const METHODS = ['list', 'read', 'import', 'push', 'resume', 'getSettings', 'setSettings', 'getBoard', 'setBoard', 'writeback', 'refresh', 'getKanban', 'getTransfers', 'receiveTransfer', 'receiveScopedTransfer', 'returnTransfer', 'verifyTransfer', 'resumeTransfer']
  const PANEL_ID = 'handoff'
  const KANBAN_RUNTIME_RELEASE = 'https://github.com/leecyno1/newma-kanban/releases/tag/newma-v0.3.0'
  const REOPEN_AFTER_RELOAD = 'newma:dsh:reopen-after-reload'
  const REOPEN_WINDOW_MS = 120000
  const kanbanConnections = new Set()
  const HOUR = 3600000
  const DAY = 86400000
  const WEEK = 7 * DAY

  /** 来源：强调色走 CSS 变量（浅/深两套）；write 标记能否回写原 Agent（jsonl 系可写，SQLite 系只读导出）。 */
  const SOURCES = [
    { id: 'codex', label: 'Codex', color: 'var(--ho-c-codex)', write: true },
    { id: 'qoder', label: 'Qoder', color: 'var(--ho-c-qoder)', write: true },
    { id: 'claude', label: 'Claude Code', color: 'var(--ho-c-claude)', write: true },
    { id: 'dsh', label: '本机 DSH', color: 'var(--ho-c-dsh)', write: true },
    { id: 'hermes', label: 'Hermes', color: 'var(--ho-c-hermes)', write: false },
    { id: 'opencode', label: 'OpenCode', color: 'var(--ho-c-opencode)', write: false },
    { id: 'openclaw', label: 'OpenClaw', color: 'var(--ho-c-openclaw)', write: false },
  ]
  /** 可回写的 jsonl 目标（交棒导出可选）。 */
  const WRITE_TARGETS = SOURCES.filter(s => s.write && s.id !== 'dsh')
  /** 进度列（对齐参考看板）：手动 lane 与来源状态分离。 */
  const LANES = [
    { id: 'todo', title: '待办', hint: '整理后启动', color: 'var(--ho-c-todo)' },
    { id: 'incomplete', title: '未完成', hint: '等待继续', color: 'var(--ho-c-incomplete)' },
    { id: 'running', title: '进行中', hint: '近期活跃', color: 'var(--ho-c-running)' },
    { id: 'review', title: '待确认', hint: '需要你的决定', color: 'var(--ho-c-review)' },
    { id: 'done', title: '已完成', hint: '你已确认完成', color: 'var(--ho-c-done)' },
  ]
  const VIEWS = [
    { id: 'active', label: '活跃' },
    { id: 'attention', label: '待确认' },
    { id: 'stale', label: '陈旧' },
    { id: 'archive', label: '归档' },
  ]

  const sourceOf = id => SOURCES.find(s => s.id === id) || { id, label: id, color: '#94a3b8' }
  const laneOf = (s, board) => (board && board.lanes && board.lanes[s.source + ':' + s.id]) || defaultLane(s)
  /** Age/last role cannot prove execution or user acceptance. */
  const defaultLane = s => {
    const age = Date.now() - Number((s && s.at) || 0)
    const last = s && s.lastRole
    if (s && s.status === 'running') return 'running'
    if (last === 'assistant') return 'review'
    return age <= 7 * DAY ? 'incomplete' : 'todo'
  }
  const isStale = (s, board) => laneOf(s, board) !== 'done' && (Date.now() - Number(s.at || 0) > WEEK)
  const projectOf = dir => {
    const p = String(dir || '').replace(/\/+$/, '')
    return p.split('/').filter(Boolean).pop() || '未分组'
  }
  /** 项目泳道强调色：按项目名哈希取色，跨项目可辨。 */
  const PROJ_COLORS = ['var(--ho-p0)', 'var(--ho-p1)', 'var(--ho-p2)', 'var(--ho-p3)', 'var(--ho-p4)', 'var(--ho-p5)', 'var(--ho-p6)', 'var(--ho-p7)']
  const projectColor = name => {
    let h = 0
    for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0
    return PROJ_COLORS[h % PROJ_COLORS.length]
  }
  const dispositionOf = (s, board) => (board && board.disposition && board.disposition[s.source + ':' + s.id]) || 'active'
  function relTime(at) {
    const d = Date.now() - Number(at || 0)
    if (!Number.isFinite(d) || d < 0) return '未知'
    const m = Math.floor(d / 60000)
    if (m < 1) return '刚刚'
    if (m < 60) return m + ' 分钟前'
    const h = Math.floor(m / 60)
    if (h < 24) return h + ' 小时前'
    const days = Math.floor(h / 24)
    if (days < 30) return days + ' 天前'
    return Math.floor(days / 30) + ' 个月前'
  }
  const sessionKey = s => s.source + ':' + s.id
  /** 显示名：用户自定义名优先，其次来源标题，最后 id。 */
  const displayName = (s, board) => (board && board.names && board.names[sessionKey(s)]) || s.title || s.id
  /** 按显示名把同格会话分组：同名会话叠成一摞（×N），消除重复卡片刷屏。 */
  function groupStacks(sessions, board) {
    const map = new Map()
    for (const s of sessions) {
      const t = displayName(s, board)
      if (!map.has(t)) map.set(t, { title: t, items: [] })
      map.get(t).items.push(s)
    }
    return [...map.values()]
  }

  /** 作用域样式：苹果风精致化——表面/文字走 DSH token，独立卡 R20 settings-card 材质 + superellipse 平滑曲线，
   *  对话框 R28 elevation，控件 R12，字重≤500（以字号/墨色分层），来源/进度用专属强调色。明暗双主题。 */
  const HANDOFF_CSS = `
.ho-page{display:flex;flex-direction:column;height:100%;min-height:0;color:var(--dsw-alias-label-primary,#111);font-family:var(--dsw-font-family-text,system-ui,-apple-system,sans-serif);font-size:14px;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;--ho-c-codex:#2563eb;--ho-c-qoder:#9333ea;--ho-c-dsh:#059669;--ho-c-todo:#64748b;--ho-c-incomplete:#d97706;--ho-c-running:#2563eb;--ho-c-review:#ea580c;--ho-c-done:#059669;--ho-c-claude:#d97757;--ho-c-hermes:#0891b2;--ho-c-opencode:#65a30d;--ho-c-openclaw:#db2777;--ho-p0:#2563eb;--ho-p1:#9333ea;--ho-p2:#059669;--ho-p3:#d97706;--ho-p4:#db2777;--ho-p5:#7c3aed;--ho-p6:#0d9488;--ho-p7:#ea580c}
body[data-ds-dark-theme] .ho-page{--ho-c-codex:#60a5fa;--ho-c-qoder:#c084fc;--ho-c-dsh:#34d399;--ho-c-todo:#94a3b8;--ho-c-incomplete:#fbbf24;--ho-c-running:#60a5fa;--ho-c-review:#fb923c;--ho-c-done:#34d399;--ho-c-claude:#e8956d;--ho-c-hermes:#22d3ee;--ho-c-opencode:#a3e635;--ho-c-openclaw:#f472b6;--ho-p0:#60a5fa;--ho-p1:#c084fc;--ho-p2:#34d399;--ho-p3:#fbbf24;--ho-p4:#f472b6;--ho-p5:#a78bfa;--ho-p6:#2dd4bf;--ho-p7:#fb923c}
.ho-hero{position:relative;padding:22px 26px 18px;border-bottom:.5px solid var(--dsw-alias-border-l4,#eee);background:linear-gradient(120deg,color-mix(in srgb,var(--ho-c-codex) 9%,transparent),color-mix(in srgb,var(--ho-c-qoder) 7%,transparent) 46%,color-mix(in srgb,var(--ho-c-dsh) 9%,transparent));background-size:220% 220%;animation:ho-hero-drift 32s ease infinite;overflow:hidden}
.ho-hero::after{content:"";position:absolute;inset:0;background:radial-gradient(680px 140px at 88% -30%,color-mix(in srgb,var(--ho-c-qoder) 14%,transparent),transparent 70%);pointer-events:none}
.ho-hero h1{position:relative;margin:0;font-size:20px;font-weight:500;line-height:28px;letter-spacing:-.01em;display:flex;align-items:center;gap:10px}
.ho-hero h1 svg{color:var(--ho-c-codex)}
.ho-hero p{position:relative;margin:5px 0 0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#555);max-width:760px}
.ho-stats{position:relative;display:flex;gap:24px;margin-top:15px;flex-wrap:wrap}
.ho-stat{display:flex;flex-direction:column;gap:1px}
.ho-stat b{font-size:20px;font-weight:500;line-height:26px;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.ho-stat span{font-size:11px;color:var(--dsw-alias-label-tertiary,#888)}
.ho-toolbar{display:flex;align-items:center;gap:10px;padding:12px 26px;border-bottom:.5px solid var(--dsw-alias-border-l4,#eee);flex-wrap:wrap;background:var(--dsw-alias-bg-layer-1,#fff)}
.ho-searchwrap{position:relative;flex:1;min-width:170px;max-width:340px;display:flex;align-items:center}
.ho-searchicon{position:absolute;left:11px;display:flex;color:var(--dsw-alias-label-tertiary,#888);pointer-events:none}
.ho-search{width:100%;height:32px;padding:0 12px 0 32px;font-size:13px;border:.5px solid var(--dsw-alias-border-l4,#ddd);border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;transition:border-color .15s,box-shadow .15s}
.ho-search::placeholder{color:var(--dsw-alias-label-tertiary,#999)}
.ho-search:focus{outline:none;border-color:var(--dsw-focus-ring-color,#6366f1);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-focus-ring-color,#6366f1) 18%,transparent)}
.ho-select{height:32px;padding:0 10px;font-size:13px;border:.5px solid var(--dsw-alias-border-l4,#ddd);border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;cursor:pointer;transition:border-color .15s}
.ho-select:hover{border-color:var(--dsw-alias-border-l3,#ccc)}
.ho-views{display:flex;gap:4px;flex-wrap:wrap}
.ho-view{height:28px;padding:0 11px;font-size:13px;border:none;background:transparent;border-radius:var(--dsw-radius-sm,8px);corner-shape:superellipse(1.5);color:var(--dsw-alias-label-secondary,#555);cursor:pointer;display:inline-flex;align-items:center;transition:background .15s,color .15s}
.ho-view:hover{background:var(--dsw-alias-interactive-bg-hover,#eef2ff)}
.ho-view[data-on="true"]{background:var(--dsw-alias-interactive-bg-hover,#eef2ff);color:var(--dsw-alias-label-primary,#111);font-weight:500}
.ho-view b{font-weight:500;margin-left:5px;font-size:12px;font-variant-numeric:tabular-nums;opacity:.7}
.ho-seg{display:inline-flex;gap:2px;padding:2px;border:.5px solid var(--dsw-alias-border-l4,#eee);border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);background:var(--dsw-alias-bg-layer-2,#f4f4f5)}
.ho-segbtn{height:26px;padding:0 13px;font-size:13px;border:none;background:transparent;border-radius:var(--dsw-radius-sm,8px);corner-shape:superellipse(1.5);color:var(--dsw-alias-label-secondary,#555);cursor:pointer;transition:background .18s,color .18s,box-shadow .18s}
.ho-segbtn[data-on="true"]{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);font-weight:500;box-shadow:0 1px 3px rgba(0,0,0,.1)}
.ho-btn{height:32px;padding:0 14px;font-size:13px;border:.5px solid var(--dsw-alias-border-l4,#ddd);background:var(--dsw-alias-bg-layer-1,#fff);border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);color:inherit;cursor:pointer;transition:background .15s,border-color .15s}
.ho-btn:hover{background:var(--dsw-alias-interactive-bg-hover,#eef2ff);border-color:var(--dsw-alias-border-l3,#ccc)}
.ho-btn:disabled{opacity:.5;cursor:default}
.ho-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#6366f1);outline-offset:2px}
.ho-board{flex:1;min-height:0;display:flex;gap:16px;padding:18px 26px 22px;overflow-x:auto;align-items:flex-start}
.ho-col{flex:0 0 288px;display:flex;flex-direction:column;max-height:100%;min-height:140px;border:.5px solid var(--dsw-alias-border-l4,#eee);border-radius:var(--dsw-radius-lg,16px);corner-shape:superellipse(1.5);background:var(--dsw-alias-bg-layer-1,#fff);overflow:hidden;transition:box-shadow .18s,border-color .18s}
.ho-col[data-drop="true"]{border-color:var(--ho-lane,#94a3b8);box-shadow:0 0 0 3px color-mix(in srgb,var(--ho-lane,#94a3b8) 28%,transparent)}
.ho-colhead{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:.5px solid var(--dsw-alias-border-l4,#eee);background:linear-gradient(90deg,color-mix(in srgb,var(--ho-lane,#94a3b8) 9%,transparent),transparent 72%)}
.ho-dot{width:8px;height:8px;border-radius:50%;corner-shape:round;background:var(--ho-lane,#94a3b8);flex:none}
.ho-colhead b{font-size:13px;font-weight:500}
.ho-colhead small{font-size:11px;color:var(--dsw-alias-label-tertiary,#888)}
.ho-count{margin-left:auto;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#555);background:var(--dsw-alias-interactive-bg-hover,#eef2ff);padding:1px 9px;border-radius:999px;corner-shape:round;font-variant-numeric:tabular-nums}
.ho-cards{display:flex;flex-direction:column;gap:10px;padding:12px;overflow-y:auto;min-height:40px}
.ho-card{position:relative;padding:12px 14px;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,#eee));border-radius:var(--dsw-radius-xl,20px);corner-shape:superellipse(1.5);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,#fff));cursor:pointer;transition:transform .18s cubic-bezier(.2,.8,.2,1),border-color .18s,box-shadow .18s}
.ho-card:hover{transform:translateY(-2px);border-color:var(--dsw-alias-border-l3,#ccc);box-shadow:0 6px 20px rgba(0,0,0,.07)}
body[data-ds-dark-theme] .ho-card:hover{box-shadow:0 6px 22px rgba(0,0,0,.4)}
.ho-card:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#6366f1);outline-offset:2px}
.ho-card[data-drag="true"]{opacity:.4}
.ho-cardtop{display:flex;align-items:flex-start;gap:8px}
.ho-lanedot{width:7px;height:7px;border-radius:50%;corner-shape:round;background:var(--ho-lane,#94a3b8);flex:none;margin-top:6px}
.ho-cardtitle{flex:1;min-width:0;font-size:13px;line-height:19px;font-weight:500;letter-spacing:-.005em;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ho-cardmeta{display:flex;align-items:center;gap:8px;margin-top:9px;font-size:11px;color:var(--dsw-alias-label-tertiary,#888)}
.ho-srcchip{display:inline-flex;align-items:center;gap:5px;font-weight:500;color:var(--ho-src,#555);background:color-mix(in srgb,var(--ho-src,#555) 12%,transparent);padding:2px 8px;border-radius:var(--dsw-radius-sm,8px);corner-shape:superellipse(1.5);flex:none}
.ho-srcchip i{width:5px;height:5px;border-radius:50%;corner-shape:round;background:var(--ho-src,#555);display:inline-block}
.ho-proj{display:inline-flex;align-items:center;gap:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1;color:var(--dsw-alias-label-secondary,#666)}
.ho-proj svg{flex:none;color:var(--dsw-alias-label-tertiary,#999)}
.ho-time{margin-left:auto;flex:none;font-variant-numeric:tabular-nums}
.ho-stack{display:flex;flex-direction:column;gap:8px}
.ho-stackhead{position:relative;cursor:pointer}
.ho-stackhead::after{content:"";position:absolute;left:4px;right:-4px;top:4px;bottom:-4px;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,#eee));border-radius:var(--dsw-radius-xl,20px);corner-shape:superellipse(1.5);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,#fff));z-index:-1}
.ho-stackbadge{font-weight:500;font-size:11px;color:#fff;background:var(--ho-lane,#6366f1);padding:1px 8px;border-radius:999px;corner-shape:round;flex:none;font-variant-numeric:tabular-nums}
body[data-ds-dark-theme] .ho-stackbadge{color:#0f172a}
.ho-execbadge{font-size:10px;color:var(--dsw-alias-label-tertiary,#888);border:.5px solid var(--dsw-alias-border-l4,#ddd);padding:0 5px;border-radius:var(--dsw-radius-xs,4px);flex:none}
.ho-namerow{padding:12px 22px;border-top:.5px solid var(--dsw-alias-border-l4,#eee)}
.ho-namerow label{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary,#555)}
.ho-nameinput{flex:1;min-width:0;height:32px;padding:0 12px;font-size:13px;border:.5px solid var(--dsw-alias-border-l4,#ddd);border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit}
.ho-nameinput:focus{outline:none;border-color:var(--dsw-focus-ring-color,#6366f1);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-focus-ring-color,#6366f1) 18%,transparent)}
.ho-empty{padding:18px 12px;font-size:12px;color:var(--dsw-alias-label-tertiary,#888);text-align:center}
.ho-matrix{flex:1;min-height:0;overflow:auto;padding:18px 26px 22px;display:flex;flex-direction:column;gap:16px}
.ho-swim{border:.5px solid var(--dsw-alias-border-l4,#eee);border-radius:var(--dsw-radius-lg,16px);corner-shape:superellipse(1.5);background:var(--dsw-alias-bg-layer-1,#fff);overflow:hidden;flex:none}
.ho-swimhead{display:flex;align-items:center;gap:9px;padding:12px 16px;border-bottom:.5px solid var(--dsw-alias-border-l4,#eee);background:linear-gradient(90deg,color-mix(in srgb,var(--ho-proj,#6366f1) 8%,transparent),transparent 62%)}
.ho-swimhead>svg{flex:none;color:var(--ho-proj,#6366f1)}
.ho-swimhead b{font-size:13px;font-weight:500}
.ho-swimhead small{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}
.ho-swimbody{display:flex;overflow-x:auto}
.ho-swimcol{flex:1 0 196px;min-width:196px;border-right:.5px solid var(--dsw-alias-border-l4,#f0f0f0);padding:10px;display:flex;flex-direction:column;gap:8px}
.ho-swimcol:last-child{border-right:none}
.ho-swimcolhead{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-tertiary,#888);padding:2px 4px}
.ho-swimcolhead i{width:7px;height:7px;border-radius:50%;corner-shape:round;background:var(--ho-lane,#94a3b8);flex:none}
.ho-swimcolhead b{margin-left:auto;font-weight:500;font-variant-numeric:tabular-nums}
.ho-swimcol .ho-card{padding:10px 12px}
.ho-swimcol .ho-cardtitle{font-size:12px;line-height:17px;-webkit-line-clamp:2}
.ho-swimempty{font-size:11px;color:var(--dsw-alias-label-tertiary,#aaa);padding:6px 4px}
.ho-matrix::-webkit-scrollbar,.ho-swimbody::-webkit-scrollbar{width:8px;height:8px}
.ho-matrix::-webkit-scrollbar-thumb,.ho-swimbody::-webkit-scrollbar-thumb{background:var(--dsh-scrollbar-thumb,#c2c7d0);border-radius:4px}
.ho-matrix::-webkit-scrollbar-thumb:hover,.ho-swimbody::-webkit-scrollbar-thumb:hover{background:var(--dsh-scrollbar-thumb-hover,#a8aeb8)}
.ho-matrix::-webkit-scrollbar-track,.ho-swimbody::-webkit-scrollbar-track{background:transparent}
.ho-matrix,.ho-swimbody{scrollbar-width:thin;scrollbar-color:var(--dsh-scrollbar-thumb,#c2c7d0) transparent}
.ho-board::-webkit-scrollbar,.ho-cards::-webkit-scrollbar,.ho-preview::-webkit-scrollbar{width:8px;height:8px}
.ho-board::-webkit-scrollbar-thumb,.ho-cards::-webkit-scrollbar-thumb,.ho-preview::-webkit-scrollbar-thumb{background:var(--dsh-scrollbar-thumb,#c2c7d0);border-radius:4px}
.ho-board::-webkit-scrollbar-thumb:hover,.ho-cards::-webkit-scrollbar-thumb:hover,.ho-preview::-webkit-scrollbar-thumb:hover{background:var(--dsh-scrollbar-thumb-hover,#a8aeb8)}
.ho-board::-webkit-scrollbar-track,.ho-cards::-webkit-scrollbar-track,.ho-preview::-webkit-scrollbar-track{background:transparent}
.ho-board,.ho-cards,.ho-preview{scrollbar-width:thin;scrollbar-color:var(--dsh-scrollbar-thumb,#c2c7d0) transparent}
.ho-scrim{position:fixed;inset:0;background:rgba(0,0,0,.32);backdrop-filter:blur(10px) saturate(1.2);-webkit-backdrop-filter:blur(10px) saturate(1.2);display:flex;align-items:center;justify-content:center;z-index:60;padding:24px}
.ho-dialog{width:660px;max-width:94vw;max-height:86vh;display:flex;flex-direction:column;border:0;border-radius:var(--dsw-radius-panel,28px);corner-shape:superellipse(1.5);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#111);box-shadow:var(--dsw-elevation-prominent,0 24px 64px rgba(0,0,0,.28));overflow:hidden}
.ho-dhead{display:flex;align-items:flex-start;gap:12px;padding:18px 22px;border-bottom:.5px solid var(--dsw-alias-border-l4,#eee)}
.ho-dhead h2{margin:0;font-size:15px;font-weight:500;line-height:22px;flex:1;min-width:0;letter-spacing:-.01em}
.ho-dsub{display:flex;align-items:center;gap:8px;margin-top:6px;font-size:12px;color:var(--dsw-alias-label-tertiary,#888);flex-wrap:wrap}
.ho-x{border:none;background:transparent;font-size:16px;cursor:pointer;color:var(--dsw-alias-label-secondary,#555);padding:4px 8px;border-radius:var(--dsw-radius-sm,8px);corner-shape:superellipse(1.5);transition:background .15s}
.ho-x:hover{background:var(--dsw-alias-interactive-bg-hover,#eef2ff)}
.ho-preview{flex:1;min-height:80px;overflow-y:auto;padding:16px 22px;font-size:13px;line-height:1.65}
.ho-turn{margin-bottom:12px}
.ho-turn b{color:var(--dsw-alias-label-secondary,#555);font-weight:500}
.ho-dctrl{display:flex;align-items:center;gap:12px;padding:14px 22px;border-top:.5px solid var(--dsw-alias-border-l4,#eee);flex-wrap:wrap}
.ho-dctrl label{font-size:12px;color:var(--dsw-alias-label-secondary,#555);display:flex;align-items:center;gap:6px}
.ho-actions{display:flex;gap:10px;padding:16px 22px;border-top:.5px solid var(--dsw-alias-border-l4,#eee);flex-wrap:wrap;align-items:center}
.ho-primary{height:36px;padding:0 18px;font-size:13px;font-weight:500;border:none;border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);background:linear-gradient(120deg,#3b82f6,#6366f1);color:#fff;cursor:pointer;box-shadow:0 2px 8px color-mix(in srgb,#6366f1 32%,transparent);transition:filter .15s,transform .15s}
.ho-primary:hover{filter:brightness(1.06);transform:translateY(-1px)}
.ho-primary:disabled{opacity:.5;cursor:default;transform:none}
.ho-note{font-size:12px;color:var(--dsw-alias-label-tertiary,#888);padding:0 22px 14px}
.ho-note[data-err="true"]{color:var(--dsw-alias-state-error,#dc2626)}
.ho-loading{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;color:var(--dsw-alias-label-tertiary,#888);font-size:13px;padding:24px}
.ho-skelwrap{width:min(440px,80%);display:flex;flex-direction:column;gap:12px}
@keyframes ho-dialog-in{from{opacity:0;transform:scale(.96) translateY(10px)}to{opacity:1;transform:none}}
@keyframes ho-card-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@keyframes ho-hero-drift{0%{background-position:0% 50%}50%{background-position:100% 50%}100%{background-position:0% 50%}}
@keyframes ho-drop-pulse{0%,100%{box-shadow:0 0 0 3px color-mix(in srgb,var(--ho-lane,#94a3b8) 28%,transparent)}50%{box-shadow:0 0 0 6px color-mix(in srgb,var(--ho-lane,#94a3b8) 46%,transparent)}}
@keyframes ho-shimmer{0%{background-position:-400px 0}100%{background-position:400px 0}}
@keyframes ho-toast-in{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
.ho-dialog{animation:ho-dialog-in .24s cubic-bezier(.2,.8,.2,1)}
.ho-card{animation:ho-card-in .28s cubic-bezier(.2,.8,.2,1) both}
.ho-col[data-drop="true"]{animation:ho-drop-pulse 1.1s ease infinite}
.ho-skeleton{height:56px;border-radius:var(--dsw-radius-xl,20px);corner-shape:superellipse(1.5);background:linear-gradient(90deg,var(--dsw-alias-interactive-bg-hover,#eef2ff) 25%,var(--dsw-alias-bg-layer-1,#fff) 50%,var(--dsw-alias-interactive-bg-hover,#eef2ff) 75%);background-size:800px 100%;animation:ho-shimmer 1.2s linear infinite}
.ho-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);display:flex;align-items:center;gap:12px;padding:11px 18px;border-radius:var(--dsw-radius-md,12px);corner-shape:superellipse(1.5);background:#1e293b;color:#f1f5f9;font-size:13px;box-shadow:0 8px 28px rgba(0,0,0,.32);z-index:80;animation:ho-toast-in .2s cubic-bezier(.2,.8,.2,1)}
.ho-toast button{border:none;background:transparent;color:#7dd3fc;font-weight:500;font-size:13px;cursor:pointer;padding:2px 6px}
.ho-toast button:hover{text-decoration:underline}
.ho-panel-nav{padding:5px 16px;justify-content:space-between}
.ho-panel-nav .ho-seg{padding:0;gap:12px;background:none;border:0}
.ho-panel-nav .ho-segbtn{height:32px;padding:0 2px;border-radius:0;box-shadow:none;border-bottom:2px solid transparent}
.ho-panel-nav .ho-segbtn[data-on=true]{background:none;border-bottom-color:currentColor;font-weight:600}
.ho-panel-nav .ho-btn{height:28px;padding:0 10px;border-radius:7px}
.ho-settings{display:grid;gap:12px;flex:0 1 auto;overflow:auto;max-height:50vh;padding:14px 18px;border-bottom:1px solid var(--dsw-alias-border-l4,#ddd);color:var(--dsw-alias-label-primary,inherit);font-size:13px}
.ho-settings label{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ho-settings input:not([type=checkbox]),.ho-settings select{box-sizing:border-box;min-width:0;max-width:100%;min-height:30px;border:1px solid var(--dsw-alias-border-l3,#bbb);border-radius:6px;background:var(--dsw-alias-bg-layer-1,Canvas);color:inherit;padding:4px 8px;font:inherit}
.ho-settings input[type=url]{flex:1 1 200px}
.ho-settings input[type=number]{width:72px}
.ho-settings small,.ho-compatibility{font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
.ho-compatibility{margin:0;padding:8px 16px}
.ho-panel-nav .ho-segbtn:focus-visible,.ho-transfer .ho-select:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#6366f1);outline-offset:2px}
.ho-transfer{flex:1;min-height:0;overflow:auto;background:var(--dsw-alias-bg-layer-1,#fff);padding:clamp(16px,4vw,48px) clamp(12px,4vw,32px)}
.ho-transfer-inner{max-width:880px;margin-inline:auto}
.ho-transfer-header,.ho-transfer-tools,.ho-transfer-row,.ho-transfer-meta,.ho-transfer-actions,.ho-transfer-confirm{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.ho-transfer-header,.ho-transfer-row{justify-content:space-between}
.ho-transfer-header{margin-bottom:24px}
.ho-transfer-heading{flex:1 1 280px;min-width:0}
.ho-transfer h1,.ho-transfer h2,.ho-transfer h3,.ho-transfer p{margin:0}
.ho-transfer h1{font-size:24px;font-weight:600;line-height:1.35}
.ho-transfer h2{font-size:16px;font-weight:600}
.ho-transfer h3{font-size:14px;font-weight:600;overflow-wrap:anywhere}
.ho-transfer p{margin-top:6px;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-secondary,#555)}
.ho-transfer-state,.ho-transfer-card{border:1px solid var(--dsw-alias-border-l4,#ddd);border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-alias-bg-layer-1,#fff)}
.ho-transfer-state{display:grid;justify-items:center;padding:clamp(24px,6vw,64px) 16px;text-align:center}
.ho-transfer-state p{max-width:32rem}
.ho-transfer-state .ho-btn{margin-top:16px}
.ho-transfer-symbol{display:grid;place-items:center;width:48px;height:48px;margin-bottom:14px;border-radius:var(--dsw-radius-md,12px);color:var(--ho-c-codex);background:color-mix(in srgb,var(--ho-c-codex) 11%,transparent)}
.ho-transfer .ho-transfer-primary{background:color-mix(in srgb,var(--ho-c-codex) 12%,var(--dsw-alias-bg-layer-1,#fff));color:var(--ho-c-codex);border-color:transparent;font-weight:600}
.ho-transfer .ho-transfer-primary:hover{background:color-mix(in srgb,var(--ho-c-codex) 18%,var(--dsw-alias-bg-layer-1,#fff))}
.ho-transfer-tools{margin-bottom:12px}
.ho-transfer-tools .ho-searchwrap{min-width:min(170px,100%)}
.ho-transfer-tools .ho-search{box-sizing:border-box}
.ho-transfer-records{display:grid;gap:10px;list-style:none;margin:0;padding:0}
.ho-transfer-card{padding:14px 16px}
.ho-transfer-record{flex:1 1 250px;min-width:0}
.ho-transfer-meta{margin-top:7px;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary,#555)}
.ho-transfer-status{padding:2px 7px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-2,#f4f4f5)}
.ho-transfer-status[data-tone="review"]{color:var(--ho-c-review);background:color-mix(in srgb,var(--ho-c-review) 12%,transparent)}
.ho-transfer-status[data-tone="done"]{color:var(--ho-c-done);background:color-mix(in srgb,var(--ho-c-done) 12%,transparent)}
.ho-transfer-confirm{margin-top:12px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l4,#ddd)}
.ho-transfer-confirm p{flex:1 1 220px;margin:0}
.ho-transfer-result{overflow-wrap:anywhere}
.ho-transfer-command{display:grid;gap:8px;margin-top:12px;padding:12px;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-2,#f4f4f5)}
.ho-transfer-command code{white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
.ho-transfer-command button{justify-self:start}
.ho-transfer-feedback{margin-bottom:12px;padding:10px 14px;border:1px solid var(--dsw-alias-border-l4,#ddd);border-radius:var(--dsw-radius-md,12px);font-size:13px}
`

  function injectStyle() {
    if (typeof document === 'undefined') return () => {}
    const el = document.createElement('style')
    el.setAttribute('data-handoff-style', '')
    el.textContent = HANDOFF_CSS
    document.head.appendChild(el)
    return () => { el.remove() }
  }

  /** 接力 logo：DSH 原生 Fluent 描边风（16 viewBox、currentColor、stroke 1、round）。 */
  function Logo({ size = 16 }) {
    return React.createElement(
      'svg',
      { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { flex: 'none', display: 'block' } },
      React.createElement('path', { d: 'M9.4 4.6a1.8 1.8 0 0 1 2.5 2.5l-4.8 4.8a1.8 1.8 0 0 1-2.5-2.5Z' }),
      React.createElement('path', { d: 'M2.2 8.4c1.5-.9 3-.9 4.5 0', opacity: 0.5 }),
      React.createElement('path', { d: 'M2.2 11.2c1.5-.9 3-.9 4.5 0', opacity: 0.3 }),
    )
  }

  /** 文件夹图标：Fluent 描边风，项目归属提示。 */
  function FolderIcon({ size = 12 }) {
    return React.createElement(
      'svg',
      { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { flex: 'none', display: 'block' } },
      React.createElement('path', { d: 'M2 4.3a1 1 0 0 1 1-1h3.1a1 1 0 0 1 .8.4l.8 1.1H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z' }),
    )
  }

  /** 搜索图标：Fluent 描边放大镜。 */
  function SearchIcon({ size = 14 }) {
    return React.createElement(
      'svg',
      { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { flex: 'none', display: 'block' } },
      React.createElement('circle', { cx: 7, cy: 7, r: 4.2 }),
      React.createElement('path', { d: 'M10.3 10.3 13.5 13.5' }),
    )
  }

  /** 会话卡片：R20 独立卡材质，顶行进度色点 + 标题，元行来源 pill + 文件夹项目 + 相对时间。可拖拽、可点开。 */
  function Card({ s, board, onOpen, onDragStart, onDragEnd, dragging }) {
    const lane = LANES.find(l => l.id === laneOf(s, board)) || LANES[0]
    const src = sourceOf(s.source)
    return React.createElement(
      'div',
      {
        className: 'ho-card', role: 'button', tabIndex: 0, draggable: true,
        'data-drag': dragging ? 'true' : 'false',
        style: { '--ho-lane': lane.color, '--ho-src': src.color },
        onClick: () => onOpen(s),
        onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(s) } },
        onDragStart: e => { e.dataTransfer.setData('text/plain', s.source + ':' + s.id); e.dataTransfer.effectAllowed = 'move'; onDragStart(s) },
        onDragEnd: () => onDragEnd(),
      },
      React.createElement(
        'div',
        { className: 'ho-cardtop' },
        React.createElement('span', { className: 'ho-lanedot', title: lane.title }),
        React.createElement('div', { className: 'ho-cardtitle' }, displayName(s, board)),
      ),
      React.createElement(
        'div',
        { className: 'ho-cardmeta' },
        React.createElement('span', { className: 'ho-srcchip' }, React.createElement('i', null), src.label),
        s.exec ? React.createElement('span', { className: 'ho-execbadge' }, '自动') : null,
        React.createElement('span', { className: 'ho-proj' }, React.createElement(FolderIcon, { size: 12 }), projectOf(s.dir)),
        React.createElement('span', { className: 'ho-time' }, relTime(s.at)),
      ),
    )
  }

  /** 卡片摞：单会话直渲卡片；同名多会话叠成一摞（×N），点击展开看个体。 */
  function CardStack({ group, board, onOpen, onDragStart, onDragEnd, dragKey }) {
    const [open, setOpen] = React.useState(false)
    const items = group.items
    if (items.length === 1) {
      const s = items[0]
      return React.createElement(Card, { s, board, onOpen, onDragStart, onDragEnd, dragging: dragKey === sessionKey(s) })
    }
    const lane = LANES.find(l => l.id === laneOf(items[0], board)) || LANES[0]
    return React.createElement(
      'div',
      { className: 'ho-stack' },
      React.createElement(
        'div',
        { className: 'ho-card ho-stackhead', role: 'button', tabIndex: 0, style: { '--ho-lane': lane.color }, onClick: () => setOpen(v => !v), onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(v => !v) } } },
        React.createElement(
          'div',
          { className: 'ho-cardtop' },
          React.createElement('span', { className: 'ho-lanedot', title: lane.title }),
          React.createElement('div', { className: 'ho-cardtitle' }, group.title),
        ),
        React.createElement(
          'div',
          { className: 'ho-cardmeta' },
          React.createElement('span', { className: 'ho-stackbadge' }, '×' + items.length),
          React.createElement('span', { className: 'ho-proj' }, open ? '点击收起' : '重复会话 · 点击展开'),
        ),
      ),
      open ? items.map(s => React.createElement(Card, { key: sessionKey(s), s, board, onOpen, onDragStart, onDragEnd, dragging: dragKey === sessionKey(s) })) : null,
    )
  }

  /** 进度列：色条头 + 计数 + 可投放卡片列表。 */
  function Column({ lane, sessions, board, onOpen, onDrop, dragKey, onDragStart, onDragEnd }) {
    const [over, setOver] = React.useState(false)
    return React.createElement(
      'div',
      {
        className: 'ho-col', style: { '--ho-lane': lane.color }, 'data-drop': over ? 'true' : 'false',
        onDragOver: e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (!over) setOver(true) },
        onDragLeave: () => setOver(false),
        onDrop: e => { e.preventDefault(); setOver(false); const key = e.dataTransfer.getData('text/plain'); if (key) onDrop(key, lane.id) },
      },
      React.createElement(
        'div',
        { className: 'ho-colhead' },
        React.createElement('span', { className: 'ho-dot' }),
        React.createElement('b', null, lane.title),
        React.createElement('small', null, lane.hint),
        React.createElement('span', { className: 'ho-count' }, sessions.length),
      ),
      React.createElement(
        'div',
        { className: 'ho-cards' },
        sessions.length === 0
          ? React.createElement('div', { className: 'ho-empty' }, '拖拽会话到此列')
          : groupStacks(sessions, board).map(g => React.createElement(CardStack, { key: g.title, group: g, board, onOpen, onDragStart, onDragEnd, dragKey })),
      ),
    )
  }

  /** 项目泳道：一个项目行，内含 5 个进度列单元，构成项目 × 进度矩阵。可投放换 lane。 */
  function Swimlane({ project, dir, sessions, board, onOpen, onDrop, dragKey, onDragStart, onDragEnd }) {
    const color = projectColor(project)
    return React.createElement(
      'div',
      { className: 'ho-swim', style: { '--ho-proj': color } },
      React.createElement(
        'div',
        { className: 'ho-swimhead' },
        React.createElement(FolderIcon, { size: 15 }),
        React.createElement('b', null, project),
        React.createElement('small', null, dir || ''),
        React.createElement('span', { className: 'ho-count' }, sessions.length),
      ),
      React.createElement(
        'div',
        { className: 'ho-swimbody' },
        LANES.map(l => {
          const cell = sessions.filter(s => laneOf(s, board) === l.id)
          return React.createElement(
            'div',
            {
              className: 'ho-swimcol', key: l.id, style: { '--ho-lane': l.color },
              onDragOver: e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move' },
              onDrop: e => { e.preventDefault(); const key = e.dataTransfer.getData('text/plain'); if (key) onDrop(key, l.id) },
            },
            React.createElement('div', { className: 'ho-swimcolhead' }, React.createElement('i', null), l.title, React.createElement('b', null, cell.length)),
            cell.length === 0
              ? React.createElement('div', { className: 'ho-swimempty' }, '—')
              : groupStacks(cell, board).map(g => React.createElement(CardStack, { key: g.title, group: g, board, onOpen, onDragStart, onDragEnd, dragKey })),
          )
        }),
      ),
    )
  }

  /** 历史会话预览：原端命令与宿主导入分开，不自动启动 CLI。 */
  function SessionDialog({ s, board, call, ctx, onClose, onBoard, onToast }) {
    const [preview, setPreview] = React.useState(null)
    const [note, setNote] = React.useState('')
    const [err, setErr] = React.useState(false)
    const [busy, setBusy] = React.useState(false)
    const src = sourceOf(s.source)
    const selfWrite = src.write && s.source !== 'dsh'
    const [target, setTarget] = React.useState(selfWrite ? s.source : 'qoder')
    const [name, setName] = React.useState((board && board.names && board.names[sessionKey(s)]) || '')
    const lane = laneOf(s, board)
    const saveName = () => { call('setBoard', { key: sessionKey(s), name }).then(onBoard).catch(() => {}) }

    React.useEffect(() => {
      let alive = true
      call('read', { source: s.source, id: s.id, limit: 14 })
        .then(d => { if (alive) setPreview(d) })
        .catch(e => { if (alive) { setNote(String((e && e.message) || e)); setErr(true) } })
      return () => { alive = false }
    }, [s.source, s.id])

    const run = async (fn, okMsg) => {
      setBusy(true); setErr(false); setNote('')
      try { const r = await fn(); setNote(okMsg(r)); return r }
      catch (e) { setNote(String((e && e.message) || e)); setErr(true) }
      finally { setBusy(false) }
    }
    const continueDev = async () => {
      if (s.source === 'dsh') {
        const opened = await run(async () => { await ctx.uiWorkspace.openSession(s.id); return true }, () => '已打开宿主对话')
        if (opened) onClose()
      } else await run(() => call('resume', { source: s.source, id: s.id }), x => `在原项目终端执行（本页没有启动 CLI）：\n${x.command}`)
    }
    const receive = () => run(() => call('import', { source: s.source, id: s.id }), x => `已接棒 ${x.turns} 轮 → DSH`).then(r => { if (r && ctx && ctx.uiWorkspace) { ctx.uiWorkspace.openSession(r.sessionId); onClose() } })
    const handoff = () => run(() => call('writeback', { source: s.source, id: s.id, target }), x => `已交棒 → ${x.path}`)
    const changeLane = e => call('setBoard', { key: s.source + ':' + s.id, lane: e.target.value }).then(onBoard).catch(() => {})
    const archive = () => {
      const key = sessionKey(s)
      const next = dispositionOf(s, board) === 'archive' ? 'active' : 'archive'
      call('setBoard', { key, disposition: next }).then(b => {
        onBoard(b); onClose()
        if (next === 'archive' && onToast) onToast('已归档「' + displayName(s, board) + '」', () => { call('setBoard', { key, disposition: 'active' }).then(onBoard).catch(() => {}) })
      }).catch(() => {})
    }

    return React.createElement(
      'div',
      { className: 'ho-scrim', onClick: e => e.target === e.currentTarget && onClose() },
      React.createElement(
        'div',
        { className: 'ho-dialog', role: 'dialog', 'aria-modal': true },
        React.createElement(
          'div',
          { className: 'ho-dhead' },
          React.createElement('div', { style: { flex: 1, minWidth: 0 } },
            React.createElement('h2', null, s.title || s.id),
            React.createElement('div', { className: 'ho-dsub' },
              React.createElement('span', { className: 'ho-src', style: { '--ho-src': src.color } }, React.createElement('i', null), src.label),
              React.createElement('span', null, projectOf(s.dir)),
              React.createElement('span', null, relTime(s.at)),
              React.createElement('span', null, s.id),
            ),
          ),
          React.createElement('button', { className: 'ho-x', onClick: onClose, 'aria-label': '关闭' }, '✕'),
        ),
        React.createElement(
          'div',
          { className: 'ho-preview' },
          preview
            ? (preview.digests || []).map((x, i) => React.createElement('div', { key: i, className: 'ho-turn' }, React.createElement('b', null, x.role + ': '), (x.text || '').slice(0, 280)))
            : React.createElement('div', { className: 'ho-empty' }, err ? note : '读取摘要中…'),
        ),
        React.createElement(
          'div',
          { className: 'ho-namerow' },
          React.createElement('label', null, '自定义命名',
            React.createElement('input', { className: 'ho-nameinput', value: name, placeholder: s.title || '给这个会话起个名字', onChange: e => setName(e.target.value), onBlur: saveName, onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); saveName() } } })),
        ),
        React.createElement(
          'div',
          { className: 'ho-dctrl' },
          React.createElement('label', null, '进度',
            React.createElement('select', { className: 'ho-select', value: lane, onChange: changeLane },
              LANES.map(l => React.createElement('option', { key: l.id, value: l.id }, l.title)))),
          !selfWrite
            ? React.createElement('label', null, '交棒目标',
              React.createElement('select', { className: 'ho-select', value: target, onChange: e => setTarget(e.target.value) },
                WRITE_TARGETS.map(w => React.createElement('option', { key: w.id, value: w.id }, w.label))))
            : null,
          React.createElement('button', { className: 'ho-btn', onClick: archive }, dispositionOf(s, board) === 'archive' ? '移出归档' : '归档'),
        ),
        React.createElement(
          'div',
          { className: 'ho-actions' },
          React.createElement('button', { className: 'ho-primary', disabled: busy, onClick: continueDev }, s.source === 'dsh' ? '继续宿主对话' : '原端续聊命令'),
          s.source !== 'dsh' ? React.createElement('button', { className: 'ho-btn', disabled: busy, onClick: receive }, '接棒到 DSH') : null,
          React.createElement('button', { className: 'ho-btn', disabled: busy, onClick: handoff }, selfWrite ? `交棒回 ${src.label}` : `交棒到 ${sourceOf(target).label}`),
        ),
        note ? React.createElement('div', { className: 'ho-note', 'data-err': err ? 'true' : 'false' }, note) : null,
      ),
    )
  }

  /** 主面板页：跨 Agent 会话矩阵看板。 */
  function BoardPage({ ctx, call }) {
    const [sessions, setSessions] = React.useState([])
    const [board, setBoard] = React.useState({ lanes: {}, disposition: {} })
    const [loading, setLoading] = React.useState(true)
    const [loadingMore, setLoadingMore] = React.useState(false)
    const [allLoaded, setAllLoaded] = React.useState(false)
    const [loadErr, setLoadErr] = React.useState('')
    const [query, setQuery] = React.useState('')
    const [source, setSource] = React.useState('all')
    const [project, setProject] = React.useState('all')
    const [view, setView] = React.useState('active')
    const [sort, setSort] = React.useState('recent')
    const [dialog, setDialog] = React.useState(null)
    const [dragKey, setDragKey] = React.useState(null)
    const [limit, setLimit] = React.useState(200)
    const [group, setGroup] = React.useState('project')
    const [showExec, setShowExec] = React.useState(false)
    const [toast, setToast] = React.useState(null)
    React.useEffect(() => {
      if (!toast) return
      const t = setTimeout(() => setToast(null), 5000)
      return () => clearTimeout(t)
    }, [toast])
    const showToast = (msg, undo) => setToast({ msg, undo })

    const fetchUpTo = React.useCallback(async lim => {
      const [r, b] = await Promise.all([call('list', { limit: lim }), call('getBoard')])
      const rows = (r && r.rows) || []
      setSessions(rows)
      setBoard(b || { lanes: {}, disposition: {} })
      setLimit(lim)
      setAllLoaded(rows.length < lim)
      return rows.length
    }, [])
    // 首屏快绘最近 200，再后台逐级拉满，确保所有项目都出现
    React.useEffect(() => {
      let cancelled = false
      ;(async () => {
        setLoading(true); setLoadErr('')
        try {
          await fetchUpTo(200)
          if (cancelled) return
          setLoading(false)
          setLoadingMore(true)
          await fetchUpTo(1000)
        } catch (e) {
          if (!cancelled) setLoadErr(String((e && e.message) || e))
        } finally {
          if (!cancelled) { setLoading(false); setLoadingMore(false) }
        }
      })()
      return () => { cancelled = true }
    }, [fetchUpTo])
    const refresh = () => { setLoadingMore(true); call('refresh').then(() => fetchUpTo(limit)).catch(e => setLoadErr(String((e && e.message) || e))).finally(() => setLoadingMore(false)) }
    const loadMore = () => { setLoadingMore(true); fetchUpTo(limit + 1000).catch(e => setLoadErr(String((e && e.message) || e))).finally(() => setLoadingMore(false)) }

    const projects = React.useMemo(() => [...new Set(sessions.map(s => projectOf(s.dir)))].sort(), [sessions])
    const q = query.trim().toLowerCase()
    const filtered = sessions.filter(s => {
      if (!showExec && s.exec) return false
      const disp = dispositionOf(s, board)
      if (view === 'archive') { if (disp !== 'archive') return false }
      else if (disp !== 'active') return false
      if (view === 'attention' && laneOf(s, board) !== 'review') return false
      if (view === 'stale' && !isStale(s, board)) return false
      if (source !== 'all' && s.source !== source) return false
      if (project !== 'all' && projectOf(s.dir) !== project) return false
      if (q && !`${s.title || ''} ${s.id} ${s.dir || ''} ${sourceOf(s.source).label}`.toLowerCase().includes(q)) return false
      return true
    })
    const sorted = [...filtered].sort((a, b) => sort === 'title' ? String(a.title || a.id).localeCompare(String(b.title || b.id)) : (Number(b.at) || 0) - (Number(a.at) || 0))
    const byLane = id => sorted.filter(s => laneOf(s, board) === id)
    const viewCount = id => sessions.filter(s => {
      const disp = dispositionOf(s, board)
      if (id === 'archive') return disp === 'archive'
      if (disp !== 'active') return false
      if (id === 'attention') return laneOf(s, board) === 'review'
      if (id === 'stale') return isStale(s, board)
      return true
    }).length

    const drop = (key, lane) => {
      setDragKey(null)
      // 乐观更新：先本地落位，宿主确认后校准，失败回读
      setBoard(b => ({ ...b, lanes: { ...b.lanes, [key]: lane } }))
      call('setBoard', { key, lane }).then(setBoard).catch(() => { call('getBoard').then(setBoard).catch(() => {}) })
    }

    if (loading) return React.createElement('div', { className: 'ho-page' }, React.createElement('div', { className: 'ho-loading' }, React.createElement('div', { className: 'ho-skelwrap' }, [0, 1, 2, 3].map(i => React.createElement('div', { key: i, className: 'ho-skeleton' }))), '正在汇聚各 Agent 会话…'))

    return React.createElement(
      'div',
      { className: 'ho-page' },
      React.createElement(
        'div',
        { className: 'ho-hero' },
        React.createElement('h1', null, React.createElement(Logo, { size: 22 }), 'newma看板'),
        React.createElement(
          'div',
          { className: 'ho-stats' },
          React.createElement('div', { className: 'ho-stat' }, React.createElement('b', null, sessions.length), React.createElement('span', null, '会话总数')),
          SOURCES.map(sc => React.createElement('div', { className: 'ho-stat', key: sc.id }, React.createElement('b', { style: { color: sc.color } }, sessions.filter(s => s.source === sc.id).length), React.createElement('span', null, sc.label))),
          React.createElement('div', { className: 'ho-stat' }, React.createElement('b', null, projects.length), React.createElement('span', null, '项目')),
        ),
      ),
      React.createElement(
        'div',
        { className: 'ho-toolbar' },
        React.createElement('div', { className: 'ho-searchwrap' },
          React.createElement('span', { className: 'ho-searchicon' }, React.createElement(SearchIcon, { size: 14 })),
          React.createElement('input', { className: 'ho-search', placeholder: '搜索标题 / 项目 / 会话…', value: query, onChange: e => setQuery(e.target.value), 'aria-label': '搜索会话' })),
        React.createElement('select', { className: 'ho-select', value: source, onChange: e => setSource(e.target.value), 'aria-label': '来源筛选' },
          React.createElement('option', { value: 'all' }, '全部来源'),
          SOURCES.map(sc => React.createElement('option', { key: sc.id, value: sc.id }, sc.label))),
        React.createElement('select', { className: 'ho-select', value: project, onChange: e => setProject(e.target.value), 'aria-label': '项目筛选' },
          React.createElement('option', { value: 'all' }, '全部项目'),
          projects.map(p => React.createElement('option', { key: p, value: p }, p))),
        React.createElement('div', { className: 'ho-views' },
          VIEWS.map(v => React.createElement('button', { key: v.id, className: 'ho-view', 'data-on': view === v.id ? 'true' : 'false', onClick: () => setView(v.id) }, v.label, React.createElement('b', null, viewCount(v.id))))),
        React.createElement('div', { className: 'ho-seg', role: 'tablist', 'aria-label': '分组方式' },
          React.createElement('button', { className: 'ho-segbtn', role: 'tab', 'aria-selected': group === 'project', 'data-on': group === 'project' ? 'true' : 'false', onClick: () => setGroup('project') }, '按项目'),
          React.createElement('button', { className: 'ho-segbtn', role: 'tab', 'aria-selected': group === 'lane', 'data-on': group === 'lane' ? 'true' : 'false', onClick: () => setGroup('lane') }, '按进度')),
        React.createElement('button', { className: 'ho-view', 'data-on': showExec ? 'true' : 'false', onClick: () => setShowExec(v => !v), title: '图像生成等工作流自动派生的 codex exec 子会话，默认隐藏' }, '自动子任务', React.createElement('b', null, sessions.filter(s => s.exec).length)),
        React.createElement('select', { className: 'ho-select', value: sort, onChange: e => setSort(e.target.value), 'aria-label': '排序' },
          React.createElement('option', { value: 'recent' }, '最近活跃'),
          React.createElement('option', { value: 'title' }, '标题')),
        React.createElement('button', { className: 'ho-btn', onClick: refresh, disabled: loadingMore }, '刷新'),
        !allLoaded ? React.createElement('button', { className: 'ho-btn', onClick: loadMore, disabled: loadingMore }, loadingMore ? '加载中…' : '加载更多') : null,
      ),
      loadErr
        ? React.createElement('div', { className: 'ho-loading' }, loadErr)
        : group === 'project'
          ? React.createElement(
            'div',
            { className: 'ho-matrix' },
            projects.filter(p => sorted.some(s => projectOf(s.dir) === p)).length === 0
              ? React.createElement('div', { className: 'ho-empty' }, '没有匹配的会话')
              : projects.filter(p => sorted.some(s => projectOf(s.dir) === p)).map(p => {
                const ps = sorted.filter(s => projectOf(s.dir) === p)
                return React.createElement(Swimlane, { key: p, project: p, dir: ps[0].dir, sessions: ps, board, onOpen: setDialog, onDrop: drop, dragKey, onDragStart: s => setDragKey(s.source + ':' + s.id), onDragEnd: () => setDragKey(null) })
              }),
          )
          : React.createElement(
            'div',
            { className: 'ho-board' },
            LANES.map(l => React.createElement(Column, { key: l.id, lane: l, sessions: byLane(l.id), board, onOpen: setDialog, onDrop: drop, dragKey, onDragStart: s => setDragKey(s.source + ':' + s.id), onDragEnd: () => setDragKey(null) })),
          ),
      dialog ? React.createElement(SessionDialog, { s: dialog, board, call, ctx, onClose: () => setDialog(null), onBoard: b => { setBoard(b); setDialog(null) }, onToast: showToast }) : null,
      toast ? React.createElement('div', { className: 'ho-toast', role: 'status' }, React.createElement('span', null, toast.msg), toast.undo ? React.createElement('button', { onClick: () => { toast.undo(); setToast(null) } }, '撤销') : null) : null,
    )
  }

  /** 设置页：Plugins 设置区的「接棒 handoff」分页。 */
  function SettingsTab({ call }) {
    const [s, setS] = React.useState(null)
    const [note, setNote] = React.useState('')
    React.useEffect(() => {
      let alive = true
      call('getSettings').then(v => { if (alive) setS(v) }).catch(e => { if (alive) setNote(String((e && e.message) || e)) })
      return () => { alive = false }
    }, [])
    const update = async patch => {
      try {
        const next = await call('setSettings', patch)
        setS(next); setNote('已保存')
        if ('kanbanUrl' in patch && next.kanbanUrl !== s.kanbanUrl) {
          for (const refresh of kanbanConnections) refresh()
        }
      }
      catch (e) { setNote(`保存失败：${(e && e.message) || e}`) }
    }
    if (!s) return React.createElement('div', { style: { padding: 16, fontSize: 13, color: 'var(--dsw-alias-label-tertiary,#888)' } }, note || '读取中…')
    const toggle = (key, label) => React.createElement('label', null, React.createElement('input', { type: 'checkbox', checked: s[key], onChange: e => update({ [key]: e.target.checked }) }), label)
    return React.createElement(
      'div',
      { className: 'ho-settings' },
      React.createElement('strong', { style: { fontSize: 14 } }, 'Kanban 设置'),
      React.createElement('label', null, '统一看板地址',
        React.createElement('input', { type: 'url', defaultValue: s.kanbanUrl || '', placeholder: 'http://127.0.0.1:端口/mod-runtime/workflow-center/',
          onBlur: e => { if (e.target.value !== (s.kanbanUrl || '')) void update({ kanbanUrl: e.target.value }) } })),
      React.createElement('small', null, '留空时尝试本机默认地址；使用其他端口或路径时请填写完整地址。打开看板不会启动 Agent。'),
      toggle('autoHandoff', '每次对话完成自动交棒'),
      React.createElement('label', null, '交棒目标',
        React.createElement('select', { value: s.autoTargets, onChange: e => update({ autoTargets: e.target.value }), },
          [['both', 'Codex + Qoder'], ['codex', '仅 Codex'], ['qoder', '仅 Qoder'], ['claude', '仅 Claude Code']].map(([v, l]) => React.createElement('option', { key: v, value: v }, l)))),
      toggle('scheduledHandoff', '定时交棒'),
      React.createElement('label', null, '间隔（分钟）',
        React.createElement('input', { type: 'number', min: 1, value: s.intervalMinutes, onChange: e => update({ intervalMinutes: Number(e.target.value) }) })),
      React.createElement('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary,#888)' } }, note || '自动交棒在每轮对话正常完成后推送当前会话；定时交棒按间隔推送最近活跃会话。'),
    )
  }

  /**
   * 调宿主半：同源 POST 到 Host 路由。
   * @param method 端口方法
   * @param args 参数对象
   * @returns {Promise<unknown>} 路由返回的 result
   */
  async function call(method, args) {
    if (!METHODS.includes(method)) throw new Error('接棒：未知端口方法 ' + method)
    const res = await fetch(`${ROUTE}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-handoff-request': '1' },
      body: JSON.stringify(args ?? {}),
      credentials: 'same-origin',
    })
    let body = null
    try { body = await res.json() } catch { /* 非 JSON 响应按状态码报错 */ }
    if (!res.ok || !body || body.ok !== true) {
      const error = new Error((body && body.error) || `Kanban：宿主返回 HTTP ${res.status}`)
      error.status = res.status
      error.code = body?.code
      throw error
    }
    return body.result
  }

  const DSH_SESSIONS_PROTOCOL = 'kanban:dsh-sessions:v1'
  const DSH_SESSIONS_LIMIT = 500
  const entireSnapshot = state => state
  // An explicitly pending Workspace snapshot has not classified the catalog yet.
  const archiveIds = state => state?.phase === 'pending' ? null : state?.archivedSessionIds
  const noSnapshot = () => undefined
  const readyConnection = () => 'ready'
  const noSubscription = () => () => {}

  function reloadBoardHost() {
    try { window.sessionStorage.setItem(REOPEN_AFTER_RELOAD, String(Date.now())) } catch { /* reload still works without storage */ }
    window.location.reload()
  }

  function restoreBoardAfterReload(ctx) {
    try {
      const requested = window.sessionStorage.getItem(REOPEN_AFTER_RELOAD)
      if (requested === null) return
      window.sessionStorage.removeItem(REOPEN_AFTER_RELOAD)
      const age = Date.now() - Number(requested)
      if (age >= 0 && age <= REOPEN_WINDOW_MS) ctx.layout?.selectPanel?.(PANEL_ID)
    } catch { /* the user can always reopen the board from the sidebar */ }
  }

  // Public projections do not identify their accepted generation or baseline.
  // Keep invalidation across panel mounts until the whole DSH client reloads.
  const connectionFilterScopes = new WeakMap()
  function watchBoardConnection(source) {
    if (typeof source?.getSnapshot !== 'function' || typeof source?.subscribe !== 'function') return
    const listeners = new Set()
    let generation = source.getSnapshot()?.id
    let awaitingFirstConnection = generation === undefined
    // DSH starts the client-local counter at zero and assigns 1 to the first
    // established connection. Its session list still has to reach ready.
    let state = generation === undefined ? 'disconnected' : generation === 1 ? 'ready' : 'reload-required'
    const changed = () => {
      const next = source.getSnapshot()?.id
      if (next === generation) return
      generation = next
      if (next === undefined) state = 'disconnected'
      else {
        state = awaitingFirstConnection && next === 1 ? 'ready' : 'reload-required'
        awaitingFirstConnection = false
      }
      for (const listener of [...listeners]) listener()
    }
    const off = source.subscribe(changed)
    changed()
    return {
      getSnapshot: () => state,
      filterScope() {
        if (state !== 'ready') return
        let id = connectionFilterScopes.get(source)
        if (!id) { id = crypto.randomUUID(); connectionFilterScopes.set(source, id) }
        return id
      },
      subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
      dispose: () => { off(); listeners.clear() },
    }
  }

  // Use the same immutable, read-only catalog as DSH's Workspace browser.
  function boardSessionSnapshot(list, archivedIds, statuses) {
    if (archivedIds === null || list?.phase !== 'ready' || !Array.isArray(list.ids) || !list.byId) return null
    const archived = new Set(archivedIds)
    const rows = []
    for (const id of new Set(list.ids)) {
      if (typeof id !== 'string' || !id || id.length > 256 || !Object.hasOwn(list.byId, id)) continue
      const session = list.byId[id]
      if (!session || session.id !== id || session.origin === 'subagent' || session.blank === true) continue
      const isArchived = archived.has(id)
      const pending = statuses?.get(id)?.pendingInteraction
      const kind = !isArchived && pending?.sessionId === id ? pending.kind : undefined
      const waitingFor = kind === 'approval' ? 'approval' : kind === 'question' || kind === 'plan-review' ? 'input' : undefined
      rows.push({
        id, title: typeof session.displayTitle === 'string' ? session.displayTitle.slice(0, 240) : '',
        cwd: typeof session.cwd === 'string' ? session.cwd.slice(0, 4096) : '',
        updatedAt: Number.isFinite(session.updatedAt) ? session.updatedAt : null,
        running: session.running === true, archived: isArchived,
        ...(waitingFor ? { waitingFor } : {}),
      })
    }
    rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id))
    return { rows, recent: { rows: rows.slice(0, DSH_SESSIONS_LIMIT), hasMore: rows.length > DSH_SESSIONS_LIMIT,
      attentionAvailable: typeof statuses?.get === 'function' && archivedIds != null } }
  }

  function boardHistoryFilter(value) {
    if (typeof value?.query !== 'string' || value.query.length > 4096
      || typeof value.project !== 'string' || value.project.length > 4096
      || !['active', 'attention', 'stale', 'archive'].includes(value.view)) return
    return { query: value.query.trim().toLocaleLowerCase(), project: value.project, view: value.view }
  }

  // Mirrors the shared board's projectPathKey in the standalone host bundle.
  function projectPathKey(path) {
    if (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')) {
      return path.replace(/[\\/]+$/, match => /^[A-Za-z]:[\\/]+$/.test(path) ? match[0] : '')
    }
    return path.startsWith('/') ? path.replace(/\/+$/, '') || '/' : path
  }

  function matchBoardHistory(rows, { query, project, view }) {
    const terms = query.match(/\S+/g) || []
    const selectedProject = projectPathKey(project)
    const staleBefore = Date.now() - 7 * 86400000
    return rows.filter(row => {
      if (row.archived !== (view === 'archive') || (view === 'attention' && !row.waitingFor)
        || (view === 'stale' && (row.running || !(row.updatedAt > 0 && row.updatedAt <= 8.64e15 && row.updatedAt < staleBefore)))) return false
      if (selectedProject && projectPathKey(row.cwd || '未分组') !== selectedProject) return false
      if (!query) return true
      const name = row.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
      const text = [row.title.trim() || row.id, name, row.cwd, '本机 DSH'].join(' ').toLocaleLowerCase()
      return terms.every(term => text.includes(term))
    })
  }

  function historyAttentionCount(rows, filter, matched) {
    if (filter.view === 'attention') return matched.length
    if (filter.view === 'active') return matched.reduce((count, row) => count + Number(!!row.waitingFor), 0)
    return matchBoardHistory(rows, { ...filter, view: 'attention' }).length
  }

  function KanbanPanelWithSessions({ useSessions, useWorkspaces = noSnapshot, useSessionStatus = noSnapshot, ...props }) {
    const list = useSessions(entireSnapshot)
    const archived = useWorkspaces(archiveIds)
    const statuses = useSessionStatus(entireSnapshot)
    const sessions = React.useMemo(() => boardSessionSnapshot(list, archived, statuses), [list, archived, statuses])
    return React.createElement(KanbanPanel, { ...props, sessions })
  }

  /** The same board UI/connection, not an alternate Agent execution engine. */
  function KanbanPanel({ ctx, call, sessions, boardConnection }) {
    const [url, setUrl] = React.useState(null)
    const [pluginVersion, setPluginVersion] = React.useState(null)
    const [scopedStores, setScopedStores] = React.useState(null)
    const [error, setError] = React.useState('')
    const [mode, setMode] = React.useState('runtime')
    const [retry, setRetry] = React.useState(0)
    const [legacy, setLegacy] = React.useState(false)
    const [configure, setConfigure] = React.useState(false)
    React.useEffect(() => {
      const refresh = () => setRetry(value => value + 1)
      kanbanConnections.add(refresh)
      return () => kanbanConnections.delete(refresh)
    }, [])
    React.useEffect(() => {
      let alive = true
      setError('')
      const parentOrigin = window.location.protocol === 'dsh-app:' && window.location.hostname === 'app' ? 'dsh-app://app' : window.location.origin
      call('getKanban', { parentOrigin, tryDefault: true }).then(result => {
        if (alive) { setPluginVersion(result.pluginVersion); setScopedStores(result.scopedStores); setUrl(result.url || ''); setLegacy(false) }
      }).catch(reason => {
        if (!alive) return
        if (reason.status === 404) { setLegacy(true); setUrl(''); return }
        setUrl(null)
        setError('无法读取看板地址：' + String(reason.message || reason))
      })
      return () => { alive = false }
    }, [retry])
    if (url === '') return React.createElement('div', { style: { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' } },
      React.createElement('div', { className: 'ho-toolbar', role: 'status' },
        React.createElement('span', null, legacy ? '当前是旧交接看板，未接通原 Agent 对话；需重载 DSH 插件后连接统一 Kanban' : '尚未连接统一 Kanban；下面仅为历史交接看板'),
        !legacy ? React.createElement('button', { className: 'ho-btn', onClick: () => setConfigure(value => !value) }, '连接统一看板') : null,
        React.createElement('button', { className: 'ho-btn', onClick: () => setRetry(value => value + 1) }, '重新检测')),
      configure ? React.createElement(SettingsTab, { call }) : null,
      React.createElement('div', { style: { flex: 1, minHeight: 0 } }, React.createElement(BoardPage, { ctx, call })))
    return React.createElement('div', { className: 'ho-page' },
      React.createElement('nav', { className: 'ho-toolbar ho-panel-nav', 'aria-label': 'newma 看板视图' },
        React.createElement('div', { className: 'ho-seg' },
          React.createElement('button', { className: 'ho-segbtn', onClick: () => setMode('runtime'), 'aria-pressed': mode === 'runtime', 'data-on': mode === 'runtime' }, 'newma看板'),
          React.createElement('button', { className: 'ho-segbtn', onClick: () => setMode('handoff'), 'aria-pressed': mode === 'handoff', 'data-on': mode === 'handoff' }, '接棒 / 交棒')),
        mode === 'runtime' ? React.createElement('button', { className: 'ho-btn', onClick: () => setConfigure(value => !value), 'aria-expanded': configure }, '看板设置') : null),
      mode === 'runtime' && error ? React.createElement('div', { role: 'alert', style: { padding: 12 } }, error,
        React.createElement('button', { className: 'ho-btn', onClick: () => setRetry(v => v + 1) }, '重试连接')) : null,
      mode === 'runtime' && url === null && !error ? React.createElement('p', { role: 'status' }, '正在连接 Kanban…') : null,
      configure && mode === 'runtime' ? React.createElement(SettingsTab, { call }) : null,
      url ? React.createElement('div', { hidden: mode !== 'runtime', style: { flex: 1, minHeight: 0 } },
        React.createElement(KanbanFrame, { key: url, url, ctx, call, sessions, boardConnection, active: mode === 'runtime', configure, pluginVersion, scopedStores,
          onLegacy: () => { setConfigure(false); setUrl('') } })) : null,
      mode === 'handoff' ? React.createElement(TransferList, { ctx, call, onBackToBoard: () => setMode('runtime') }) : null)
  }

  const transferStatuses = {
    preparing: { label: '正在读取', detail: '正在读取来源会话。' },
    'source-failed': { label: '读取失败', tone: 'review', detail: '读取来源未完成，尚未开始导入。修复来源后可在看板重新确认接棒。' },
    receiving: { label: '正在导入', detail: '请等待 DSH 确认导入结果。' },
    received: { label: '已接棒', tone: 'done' },
    returning: { label: '正在回填', detail: '请等待目标工具确认回填结果。' },
    returned: { label: '已回填', tone: 'done' },
    unconfirmed: { label: '待核验', tone: 'review', detail: '结果待核验，请检查宿主或目标工具中的会话，核实前请勿重复操作。' },
  }
  const transferDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

  function TransferRecord({ row, busy, confirming, target, call, onVerified, onOpen, onReview, onTarget, onReturn, onCancel }) {
    const [request, setRequest] = React.useState('')
    const [feedback, setFeedback] = React.useState(null)
    const [command, setCommand] = React.useState(null)
    const source = sourceOf(row.source)
    const returned = row.status !== 'unconfirmed' && row.returned?.sessionId ? row.returned : null
    const state = returned ? 'returned' : row.status
    const status = Object.hasOwn(transferStatuses, state) ? transferStatuses[state] : { label: '状态未知' }
    const created = Date.parse(row.createdAt)
    const runRead = async (method, args, onResult) => {
      setRequest(method)
      setFeedback(null)
      setCommand(null)
      try { onResult(await call(method, { id: row.id, ...args })) }
      catch (error) { setFeedback({ error: true, text: String(error?.message || error) }) }
      finally { setRequest('') }
    }
    const check = () => runRead('verifyTransfer', {}, result => {
      if (result.outcome === 'verified' || result.outcome === 'current') return onVerified(result)
      setFeedback({ text: result.outcome === 'legacy'
        ? '旧记录没有可比对的会话凭证，仍需在原工具或 DSH 手动查看。'
        : '暂未找到可确认的会话，记录仍为待核验。可以稍后再检查。' })
    })
    const showCommand = side => runRead('resumeTransfer', { side }, result => {
      if (typeof result.command !== 'string' || !result.command) throw Error('没有可用的续聊命令')
      setCommand({ side, text: result.command })
    })
    const copyCommand = async () => {
      try {
        await navigator.clipboard.writeText(command.text)
        setFeedback({ text: '已复制续聊命令' })
      } catch { setFeedback({ error: true, text: '剪贴板不可用，请手动选择并复制上方命令。' }) }
    }
    return React.createElement('li', { className: 'ho-transfer-card' },
      React.createElement('div', { className: 'ho-transfer-row' },
        React.createElement('div', { className: 'ho-transfer-record' },
          React.createElement('h3', null, row.title || '未命名会话'),
          React.createElement('div', { className: 'ho-transfer-meta' },
            React.createElement('span', { className: 'ho-srcchip', style: { '--ho-src': source.color } }, React.createElement('i', null), source.label || '未知来源'),
            row.scope ? React.createElement('span', { title: row.scope }, '目录 ' + row.scope.slice(0, 12)) : null,
            React.createElement('span', { className: 'ho-transfer-status', 'data-tone': busy === row.id ? undefined : status.tone }, busy === row.id ? '正在回填' : status.label),
            Number.isFinite(created) ? React.createElement('time', { dateTime: new Date(created).toISOString() }, transferDate.format(created)) : null)),
        React.createElement('div', { className: 'ho-transfer-actions' },
          onOpen && row.hostSessionId ? React.createElement('button', { className: 'ho-btn', onClick: () => onOpen(row.hostSessionId) }, '打开 DSH 会话') : null,
          row.sourceId && (WRITE_TARGETS.some(item => item.id === row.source) || row.source === 'opencode')
            ? React.createElement('button', { className: 'ho-btn', disabled: !!request, onClick: () => showCommand('source') }, '原会话续聊命令') : null,
          row.source === 'dsh' && onOpen && row.sourceId && row.sourceId !== row.hostSessionId
            ? React.createElement('button', { className: 'ho-btn', onClick: () => onOpen(row.sourceId) }, '打开原会话') : null,
          row.status === 'unconfirmed' ? React.createElement('button', { className: 'ho-btn ho-transfer-primary', disabled: !!request || !!busy, onClick: check },
            request === 'verifyTransfer' ? '正在检查…' : '检查结果') : null,
          returned && WRITE_TARGETS.some(item => item.id === returned.target)
            ? React.createElement('button', { className: 'ho-btn ho-transfer-primary', disabled: !!request, onClick: () => showCommand('returned') }, '新会话续聊命令') : null,
          row.hostSessionId && row.status === 'received' && !row.returned ? React.createElement('button', {
            className: 'ho-btn', disabled: !!busy, 'aria-expanded': confirming, onClick: () => onReview(row),
          }, '交棒回填…') : null)),
      status.detail ? React.createElement('p', null, status.detail) : null,
      returned ? React.createElement('p', { className: 'ho-transfer-result' }, '已回填到 ' + sourceOf(returned.target).label + ' 新会话：', React.createElement('code', null, returned.sessionId)) : null,
      command ? React.createElement('div', { className: 'ho-transfer-command' },
        React.createElement('span', null, command.side === 'source' ? '在终端继续原会话' : '在终端继续回填的新会话'),
        React.createElement('code', null, command.text),
        React.createElement('button', { className: 'ho-btn', onClick: copyCommand }, '复制续聊命令')) : null,
      feedback ? React.createElement('p', { role: feedback.error ? 'alert' : 'status' }, feedback.text) : null,
      confirming ? React.createElement('div', { className: 'ho-transfer-confirm', role: 'group', 'aria-label': '确认交棒回填' },
        React.createElement('p', null, '将宿主历史写为新会话，不覆盖原端记录'),
        React.createElement('select', { className: 'ho-select', 'aria-label': '回填目标', value: target, onChange: event => onTarget(event.target.value) },
          WRITE_TARGETS.map(item => React.createElement('option', { key: item.id, value: item.id }, item.label))),
        React.createElement('button', { className: 'ho-btn ho-transfer-primary', onClick: onReturn }, '确认回填'),
        React.createElement('button', { className: 'ho-btn', onClick: onCancel }, '取消')) : null)
  }

  /** Linked host sessions; returning never silently overwrites an original active session. */
  function TransferList({ ctx, call, onBackToBoard }) {
    const [rows, setRows] = React.useState(null)
    const [readError, setReadError] = React.useState('')
    const [actionError, setActionError] = React.useState('')
    const [notice, setNotice] = React.useState('')
    const [busy, setBusy] = React.useState('')
    const [confirm, setConfirm] = React.useState(null)
    const [target, setTarget] = React.useState('codex')
    const [query, setQuery] = React.useState('')
    const [retry, setRetry] = React.useState(0)
    const writing = React.useRef(false)
    React.useEffect(() => {
      let alive = true
      call('getTransfers').then(result => {
        if (!Array.isArray(result)) throw Error('交接记录格式错误')
        if (alive) {
          setReadError('')
          setRows(result.slice().sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)))
        }
      }).catch(reason => {
        if (!alive) return
        setRows(null)
        setConfirm(null)
        setReadError(String(reason?.message || reason))
      })
      return () => { alive = false }
    }, [call, retry])
    const reload = () => {
      setRows(null)
      setReadError('')
      setConfirm(null)
      setRetry(value => value + 1)
    }
    const refresh = () => { setActionError(''); setNotice(''); reload() }
    const giveBack = async () => {
      if (!confirm || writing.current) return
      writing.current = true
      setBusy(confirm)
      setActionError('')
      setNotice('')
      setConfirm(null)
      try { await call('returnTransfer', { id: confirm, target }) }
      catch (reason) { setActionError('未收到回填成功确认：' + String(reason?.message || reason)) }
      finally {
        reload()
        writing.current = false
        setBusy('')
      }
    }
    const workspace = ctx?.uiWorkspace
    const open = async id => {
      setActionError('')
      try { await workspace.openSession(id) }
      catch (reason) { setActionError('无法打开 DSH 会话：' + String(reason?.message || reason)) }
    }
    const review = row => {
      setActionError('')
      setConfirm(row.id)
      setTarget(WRITE_TARGETS.some(item => item.id === row.source) ? row.source : 'codex')
    }
    const verified = result => {
      setActionError('')
      setNotice(result.outcome === 'verified' ? '已查到会话，交接记录已恢复。' : '已重新读取交接状态。')
      reload()
    }
    const needle = query.trim().toLowerCase()
    const visible = (rows || []).filter(row => [row.title, sourceOf(row.source).label].some(value => String(value || '').toLowerCase().includes(needle)))
    return React.createElement('section', { className: 'ho-transfer', 'aria-label': '宿主接棒记录' },
      React.createElement('div', { className: 'ho-transfer-inner' },
        React.createElement('header', { className: 'ho-transfer-header' },
          React.createElement('div', { className: 'ho-transfer-heading' },
            React.createElement('h1', null, '接棒与交棒'),
            React.createElement('p', null, '在 DSH 继续接棒的对话，或将对话历史回填到目标工具的新会话。')),
          rows ? React.createElement('button', { className: 'ho-btn', disabled: !!busy, onClick: refresh }, '刷新记录') : null),
        actionError ? React.createElement('div', { className: 'ho-transfer-feedback', role: 'alert' }, actionError) : null,
        notice ? React.createElement('div', { className: 'ho-transfer-feedback', role: 'status' }, notice) : null,
        readError ? React.createElement('div', { className: 'ho-transfer-state', role: 'alert' },
          React.createElement('h2', null, '暂时无法读取交接记录'),
          React.createElement('p', null, readError),
          React.createElement('button', { className: 'ho-btn', onClick: refresh }, '重新读取记录')) : null,
        rows === null && !readError ? React.createElement('div', { className: 'ho-transfer-state', role: 'status' }, '正在读取交接记录…') : null,
        rows?.length === 0 ? React.createElement('div', { className: 'ho-transfer-state' },
          React.createElement('div', { className: 'ho-transfer-symbol' }, React.createElement(Logo, { size: 26 })),
          React.createElement('h2', null, '还没有接棒记录'),
          React.createElement('p', null, '在看板打开支持接棒的会话，选择「导入 DSH 接棒」并确认。导入后可在这里继续 DSH 对话。'),
          onBackToBoard ? React.createElement('button', { className: 'ho-btn ho-transfer-primary', onClick: onBackToBoard }, '返回 newma 看板') : null) : null,
        rows?.length ? React.createElement('div', { className: 'ho-transfer-tools' },
          React.createElement('label', { className: 'ho-searchwrap' },
            React.createElement('span', { className: 'ho-searchicon' }, React.createElement(SearchIcon)),
            React.createElement('input', { className: 'ho-search', type: 'search', value: query, placeholder: '搜索标题或来源', 'aria-label': '搜索交接记录', onChange: event => { setQuery(event.target.value); setConfirm(null) } })),
          React.createElement('span', { className: 'ho-count', role: 'status' }, visible.length + ' 条记录')) : null,
        rows?.length > 0 && !visible.length ? React.createElement('div', { className: 'ho-transfer-state' },
          React.createElement('h2', null, '没有匹配的记录'),
          React.createElement('button', { className: 'ho-btn', onClick: () => setQuery('') }, '清除搜索')) : null,
        visible.length ? React.createElement('ul', { className: 'ho-transfer-records', 'aria-label': '交接记录' }, visible.map(row =>
          React.createElement(TransferRecord, {
            key: row.id, row, busy, confirming: confirm === row.id, target, call, onVerified: verified,
            onOpen: typeof workspace?.openSession === 'function' ? open : null, onReview: review,
            onTarget: setTarget, onReturn: giveBack, onCancel: () => setConfirm(null),
          }))) : null))
  }

  function useBoardSessionBridge(frame, url, attempt, workspace, sessions, boardConnection, pluginVersion) {
    const channel = React.useRef(null)
    const currentWorkspace = React.useRef(null)
    const snapshot = React.useRef(null)
    const serializedSnapshot = React.useRef(null)
    const scope = React.useRef(0)
    const origin = new URL(url).origin
    const invalidate = React.useCallback(() => {
      snapshot.current = null
      serializedSnapshot.current = 'null'
      scope.current++
      const current = channel.current
      if (current) {
        // Retain the subscription and request IDs while detaching old navigation.
        channel.current = { ...current, opening: false, history: null }
        current.send({ type: 'snapshot', rows: null })
      }
    }, [])
    const publish = React.useCallback((current, recent) => {
      current.send({ type: 'snapshot', rows: recent?.rows ?? null, ...(recent ? { hasMore: recent.hasMore } : {}),
        ...(recent && current.supportsHistory ? { historyScope: String(scope.current), filterScope: boardConnection?.filterScope?.(), attentionSummary: true, attentionAvailable: recent.attentionAvailable, pluginVersion } : {}) })
    }, [boardConnection, pluginVersion])
    React.useLayoutEffect(() => {
      channel.current = null
      const receive = async event => {
        const target = frame.current?.contentWindow
        if (!target || event.source !== target || event.origin !== origin) return
        const message = event.data
        if (message?.protocol !== DSH_SESSIONS_PROTOCOL || typeof message.channelId !== 'string'
          || !message.channelId || message.channelId.length > 100) return
        const send = payload => target.postMessage({ protocol: DSH_SESSIONS_PROTOCOL, channelId: message.channelId, ...payload }, origin)
        if (message.type === 'subscribe') {
          if (channel.current?.id !== message.channelId || channel.current.target !== target) {
            channel.current = { id: message.channelId, target, send, opening: false, openRequestIds: new Set(),
              supportsHistory: message.history === true, history: null }
          }
          const available = !boardConnection || boardConnection.getSnapshot() === 'ready'
          publish(channel.current, available ? snapshot.current?.recent : null)
          return
        }

        const current = channel.current
        if (!current || current.target !== target || current.id !== message.channelId
          || typeof message.requestId !== 'string' || !message.requestId || message.requestId.length > 100) return
        if (current.supportsHistory && message.scope !== String(scope.current)) return
        const available = !boardConnection || boardConnection.getSnapshot() === 'ready'
        if (message.type === 'history-cancel' && current.history?.id === message.requestId) {
          current.history = null
          return
        }
        if (message.type === 'history-request' && current.supportsHistory && available && snapshot.current?.recent.hasMore) {
          const { requestId, queryId, cursor } = message
          let history = current.history
          if (cursor === undefined) {
            const filter = boardHistoryFilter(message.filter)
            if (!filter || queryId !== requestId || history?.id === queryId) return
            const matched = matchBoardHistory(snapshot.current.rows, filter)
            history = current.history = { id: queryId, filter, matched, attentionCount: historyAttentionCount(snapshot.current.rows, filter, matched),
              end: 0, exposed: new Set() }
          } else {
            if (!history || history.id !== queryId || typeof cursor !== 'string') return
            if (cursor === history.lastPage?.cursor) {
              send({ type: 'history-page', scope: message.scope, requestId, attentionCount: history.attentionCount, rows: history.lastPage.rows, nextCursor: history.cursor })
              return
            }
            if (cursor !== history.cursor) return
          }
          const rows = history.matched.slice(history.end, history.end + DSH_SESSIONS_LIMIT)
          for (const row of rows) history.exposed.add(row.id)
          history.end += rows.length
          history.cursor = history.end < history.matched.length ? String(history.end) : undefined
          if (cursor !== undefined) history.lastPage = { cursor, rows }
          send({ type: 'history-page', scope: message.scope, requestId, attentionCount: history.attentionCount, rows, nextCursor: history.cursor })
          return
        }
        const workspace = currentWorkspace.current
        if (message.type !== 'open-request'
          || typeof message.nativeId !== 'string' || typeof workspace?.openSession !== 'function') return
        const { requestId, nativeId } = message
        if (current.openRequestIds.has(requestId)) return
        const result = status => {
          if (channel.current === current && currentWorkspace.current === workspace && frame.current?.contentWindow === target
            && (!boardConnection || boardConnection.getSnapshot() === 'ready')) {
            send({ type: 'open-result', requestId, status })
          }
        }
        if (current.opening) { result('busy'); return }
        const history = current.history
        if (!available || !(snapshot.current?.recent.rows.some(row => row.id === nativeId)
          || (history?.id === message.queryId && history?.exposed.has(nativeId)))) {
          result('unavailable'); return
        }
        current.openRequestIds.add(requestId)
        current.opening = true
        try {
          await workspace.openSession(nativeId)
          result('accepted')
        } catch { result('unavailable') }
        finally { current.opening = false }
      }
      window.addEventListener('message', receive)
      return () => { channel.current = null; window.removeEventListener('message', receive) }
    }, [frame, url, attempt, origin, boardConnection, publish])

    React.useLayoutEffect(() => {
      if (!boardConnection) return
      const changed = () => { if (boardConnection.getSnapshot() !== 'ready') invalidate() }
      const off = boardConnection.subscribe(changed)
      changed()
      return off
    }, [boardConnection, invalidate])

    React.useLayoutEffect(() => {
      const workspaceChanged = currentWorkspace.current && currentWorkspace.current !== workspace
      currentWorkspace.current = workspace
      const available = !boardConnection || boardConnection.getSnapshot() === 'ready'
      const next = available && typeof workspace?.openSession === 'function' && sessions
        ? sessions.recent ? sessions : { rows: sessions.rows, recent: sessions } : null
      const serialized = JSON.stringify(next?.recent ?? null)
      if (workspaceChanged || (!next && snapshot.current)) invalidate()
      const recentChanged = serializedSnapshot.current !== serialized
      serializedSnapshot.current = serialized
      snapshot.current = next
      const current = channel.current
      if (!next || !current) return
      if (recentChanged) publish(current, next.recent)
      const history = current.history
      if (!history) return
      const matched = matchBoardHistory(next.rows, history.filter)
      const attentionCount = historyAttentionCount(next.rows, history.filter, matched)
      if (!next.recent.hasMore || (matched.length > history.end) !== !!history.cursor
        || JSON.stringify(matched.slice(0, history.end)) !== JSON.stringify(history.matched.slice(0, history.end))) {
        current.history = null
        if (next.recent.hasMore) current.send({ type: 'history-invalidated', scope: String(scope.current), queryId: history.id })
      } else {
        history.matched = matched
        if (history.attentionCount !== attentionCount) {
          history.attentionCount = attentionCount
          current.send({ type: 'history-attention', scope: String(scope.current), queryId: history.id, attentionCount })
        }
      }
    }, [sessions, workspace, boardConnection, invalidate, publish])
    return () => { channel.current = null; scope.current++ }
  }

  function KanbanFrame({ url, ctx, call, sessions, boardConnection, active = true, configure, pluginVersion, scopedStores, onLegacy }) {
    const frame = React.useRef(null)
    const [ready, setReady] = React.useState(false)
    const [boardInfo, setBoardInfo] = React.useState(null)
    const [timedOut, setTimedOut] = React.useState(false)
    const [attempt, setAttempt] = React.useState(0)
    const [request, setRequest] = React.useState(null)
    const handoffBusy = request?.started === true
    const [handoffError, setHandoffError] = React.useState('')
    const requested = React.useRef(null)
    const handoffSubscribed = React.useRef(false)
    const connectionState = React.useSyncExternalStore(boardConnection?.subscribe ?? noSubscription, boardConnection?.getSnapshot ?? readyConnection)
    const resetSessionBridge = useBoardSessionBridge(frame, url, attempt, ctx?.uiWorkspace, sessions, boardConnection, pluginVersion)
    const origin = new URL(url).origin
    const send = message => frame.current && frame.current.contentWindow && frame.current.contentWindow.postMessage({ protocol: 'kanban:handoff:v1', ...message }, origin)
    const appearance = () => frame.current && frame.current.contentWindow && frame.current.contentWindow.postMessage({
      protocol: 'kanban:host:v1', type: 'appearance',
      theme: document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light',
    }, origin)
    React.useLayoutEffect(() => {
      const handoffFrame = frame.current
      const receive = event => {
        if (event.source !== frame.current?.contentWindow || event.origin !== origin || event.data?.protocol !== 'kanban:handoff:v1') return
        const message = event.data
        const connected = active && (!boardConnection || boardConnection.getSnapshot() === 'ready')
        if (message.type === 'probe') {
          handoffSubscribed.current = true
          send({ type: 'capabilities', import: connected && !!call && !!ctx?.uiWorkspace, scopedStores })
        }
        else if (message.type === 'withdraw' && requested.current && requested.current.requestId === message.requestId) {
          requested.current = null
          setRequest(null)
        } else if (((message.type === 'import-request' && message.scope === undefined) ||
          (message.type === 'scoped-import-request' && ['codex', 'opencode'].includes(message.source) &&
            typeof message.scope === 'string' && Array.isArray(scopedStores?.[message.source]) && scopedStores[message.source].includes(message.scope))) && connected && call && ctx?.uiWorkspace
          && SOURCES.some(source => source.id === message.source) && typeof message.nativeId === 'string' && message.nativeId.length > 0 && message.nativeId.length <= 256
          && typeof message.requestId === 'string' && message.requestId.length > 0 && message.requestId.length <= 100) {
          if (requested.current) {
            if (requested.current.requestId !== message.requestId) send({ type: 'result', requestId: message.requestId, status: 'busy' })
            return
          }
          requested.current = { requestId: message.requestId, source: message.source, id: message.nativeId, ...(message.scope ? { scope: message.scope } : {}), title: String(message.title || message.nativeId).slice(0, 160) }
          setRequest(requested.current); setHandoffError('')
        }
      }
      window.addEventListener('message', receive)
      return () => {
        window.removeEventListener('message', receive)
        if (frame.current === handoffFrame && requested.current) {
          send({ type: 'result', requestId: requested.current.requestId, status: requested.current.started ? 'unconfirmed' : 'cancelled' })
        }
        requested.current = null
        setRequest(null); setHandoffError('')
      }
    }, [url, attempt, active, scopedStores, boardConnection, call, ctx])
    React.useEffect(() => {
      setReady(false); setTimedOut(false)
      const receive = event => {
        if (event.source === (frame.current && frame.current.contentWindow) && event.origin === origin
          && event.data && event.data.protocol === 'kanban:host:v1' && event.data.type === 'ready' && event.data.host === 'dsh') {
          const info = event.data.board
          setBoardInfo(info && typeof info.version === 'string' ? { version: info.version.slice(0, 64), summary: info.attentionSummary === true } : null)
          clearTimeout(timer); setReady(true); setTimedOut(false); appearance()
        }
      }
      window.addEventListener('message', receive)
      const observer = new MutationObserver(appearance)
      observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
      const timer = setTimeout(() => setTimedOut(true), 15000)
      return () => { clearTimeout(timer); observer.disconnect(); window.removeEventListener('message', receive) }
    }, [url, attempt])
    const finish = status => {
      if (requested.current) send({ type: 'result', requestId: requested.current.requestId, status })
      requested.current = null; setRequest(null)
    }
    React.useEffect(() => {
      const changed = () => {
        const connected = active && (!boardConnection || boardConnection.getSnapshot() === 'ready')
        if (handoffSubscribed.current) send({ type: 'capabilities', import: connected && !!call && !!ctx?.uiWorkspace, scopedStores })
        if (!connected && requested.current) finish(requested.current.started ? 'unconfirmed' : 'cancelled')
      }
      changed()
      return boardConnection?.subscribe(changed)
    }, [active, boardConnection, origin, scopedStores, call, ctx])
    const receiveTransfer = async () => {
      if (!active || !request || request !== requested.current || request.started || (boardConnection && boardConnection.getSnapshot() !== 'ready')) return
      const { requestId, ...args } = request
      const current = { ...request, started: true }
      requested.current = current
      setRequest(current); setHandoffError('')
      try {
        const result = await call(current.scope ? 'receiveScopedTransfer' : 'receiveTransfer', args)
        if (requested.current !== current) return
        try { await ctx.uiWorkspace.openSession(result.hostSessionId) }
        catch (reason) {
          if (requested.current === current) {
            setHandoffError('已导入，但打开失败；请从“接棒 / 交棒”继续宿主对话：' + String(reason.message || reason))
            finish('imported')
          }
          return
        }
        if (requested.current === current) finish('opened')
      } catch (reason) {
        if (requested.current === current) {
          setHandoffError(String(reason.message || reason))
          finish(reason?.code === 'handoff-source-read-failed' ? 'source-failed' : 'unconfirmed')
        }
      }
    }
    return React.createElement('div', { style: { height: '100%', display: 'flex', flexDirection: 'column' } },
      request ? React.createElement('div', { className: 'ho-dctrl', role: 'group', 'aria-label': '确认宿主接棒' },
        React.createElement('span', null, '接棒「' + request.title + '」' + (request.scope ? '（目录 ' + request.scope.slice(0, 12) + '）' : '') + '到 DSH？导入历史，不自动发消息'),
        React.createElement('button', { className: 'ho-btn', disabled: handoffBusy, onClick: receiveTransfer }, handoffBusy ? '正在接棒…' : '确认接棒到 DSH'),
        React.createElement('button', { className: 'ho-btn', disabled: handoffBusy, onClick: () => finish('cancelled') }, '取消')) : null,
      handoffError ? React.createElement('div', { role: 'alert', style: { padding: 8 } }, handoffError) : null,
      connectionState !== 'ready' ? React.createElement('div', { role: 'status', style: { padding: '6px 12px', fontSize: 12 } },
        connectionState === 'disconnected' ? 'DSH 连接已断开，等待重新连接。会话列表与审批已撤下。'
          : 'DSH 连接已更新，会话列表等待新基线核验。请重载 DSH 界面后查看。',
        connectionState === 'reload-required' ? React.createElement('button', { onClick: reloadBoardHost }, '重载 DSH 界面') : null) : null,
      ready && configure ? React.createElement('p', { className: 'ho-compatibility' },
          '插件 ' + (pluginVersion || '版本未报告') + ' · 看板组件 ' + (boardInfo?.version || '版本未报告') + ' · ' +
          (!boardInfo?.summary ? '请升级本机看板以使用完整目录待办计数。'
            : connectionState !== 'ready' || !sessions || typeof ctx?.uiWorkspace?.openSession !== 'function'
              ? '等待读取 DSH 会话目录。' : sessions.recent?.attentionAvailable === false ? '宿主尚未提供审批或归档状态，待办数待核验。' : '已支持完整历史和待办计数。')) : null,
      !ready ? React.createElement('div', { role: timedOut ? 'alert' : 'status', style: { padding: '6px 12px', fontSize: 12 } },
        timedOut ? `尚未确认 ${new URL(url).host} 的看板就绪。首次使用请下载本机看板并按发行说明启动。已有服务时，在看板设置中核对连接地址。` : '正在加载统一看板…',
        timedOut ? React.createElement('a', { className: 'ho-btn', href: KANBAN_RUNTIME_RELEASE, target: '_blank', rel: 'noopener noreferrer' }, '下载本机看板与安装说明') : null,
        timedOut ? React.createElement('button', { onClick: () => setAttempt(v => v + 1) }, '重新加载') : null,
        timedOut && onLegacy ? React.createElement('button', { onClick: onLegacy }, '打开旧交接看板') : null) : null,
      React.createElement('iframe', { key: url + ':' + attempt, ref: frame, src: url, title: 'newma看板', hidden: !ready,
        allow: "clipboard-write 'src'",
        onLoad: () => {
          requested.current = null
          setRequest(null); setHandoffError('')
          resetSessionBridge()
          frame.current.contentWindow.postMessage({ protocol: 'kanban:host:v1', type: 'probe' }, origin)
          appearance()
        },
        style: { width: '100%', flex: 1, minHeight: 0, border: 0 } }))
  }

  const disposers = []
  function retire() {
    while (disposers.length) {
      const off = disposers.pop()
      if (typeof off === 'function') { try { off() } catch { /* 已失效就算了 */ } }
    }
  }

  /**
   * 渲染入口：上方导航行 + 主面板看板页 + 设置分页。同步返回卸印。
   * @param ctx 客户端上下文
   */
  function apply(ctx) {
    retire()
    disposers.push(injectStyle())
    // Cordis requires injection for direct service reads. Older hosts may omit this service.
    const boardConnection = watchBoardConnection(ctx.get?.('connection')?.generation)
    if (boardConnection) disposers.push(boardConnection.dispose)
    // 侧边栏上方普通插件导航行（图标 + 名称，点击由侧栏自动 selectPanel）
    const offNav = ctx.slots.inject('sidebar.panellist', () =>
      ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 15, label: 'newma看板' }, props => React.createElement(Logo, { size: (props && props.size) || 16 })))
    if (typeof offNav === 'function') disposers.push(offNav)
    // 主内容区 keyed 面板页
    const slot = 'handoff.agent.conversation'
    const agent = createNewmaAgentPanel(React, slot, '任务', 'newma看板')
    const frameOrigin = frame => {
      const url = new URL(frame.src)
      return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
        url.searchParams.get('host') === 'dsh' ? url.origin : null
    }
    const offConversation = ctx.slots.inject(slot, () => ctx.slots.register({ name: slot }, agent.Conversation))
    if (typeof offConversation === 'function') disposers.push(offConversation)
    function renderBoard(props) {
      const useSessions = props?.useSessions
      const useWorkspaces = typeof props?.useWorkspaces === 'function' ? props.useWorkspaces : undefined
      const useSessionStatus = typeof props?.useSessionStatus === 'function' ? props.useSessionStatus : undefined
      return typeof useSessions === 'function'
        ? React.createElement(KanbanPanelWithSessions, { key: `${!!useWorkspaces}:${!!useSessionStatus}`, ctx, call, useSessions, useWorkspaces, useSessionStatus, boardConnection })
        : React.createElement(KanbanPanel, { ctx, call, boardConnection })
    }
    disposers.push(agent.registerBusinessTab(ctx, 'newma-task-board', 'newma看板', frameOrigin, renderBoard))
    const offMain = ctx.slots.inject('main', () => {
      ctx.slots.register({ name: 'main', key: PANEL_ID, children: agent.children }, props =>
        React.createElement(agent.Panel, { ...props, getFrameOrigin: frameOrigin }, renderBoard(props)))
      restoreBoardAfterReload(ctx)
    })
    if (typeof offMain === 'function') disposers.push(offMain)
    // Plugins 设置区分页
    const offSettings = ctx.slots.inject('settings.plugins.tab', () =>
      ctx.slots.register({ name: 'settings.plugins.tab', id: 'handoff', order: 20, label: 'newma看板' }, () => React.createElement(SettingsTab, { call })))
    if (typeof offSettings === 'function') disposers.push(offSettings)
    return () => retire()
  }

  const inject = ['slots', 'uiWorkspace', 'layout']
  apply.inject = inject

  return { inject, apply, call, laneOf, defaultLane, isStale, projectOf, projectColor, relTime, sessionKey, displayName, groupStacks, Card, CardStack, Column, Swimlane, SessionDialog, BoardPage, SettingsTab, KanbanPanel, KanbanFrame, TransferList, LANES, SOURCES }
  },
})
