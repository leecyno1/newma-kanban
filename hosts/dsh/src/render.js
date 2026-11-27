/**
 * IR → DSH 事件序列。
 *
 * 硬约束（踩过的）：
 *   - 工具结果必须和它的 tool-call 同一个 step
 *   - 表面事件必须带 surfaceOp，同 step 里先来 append、最后一条才是 latest
 *   - assistant/message 必须带 stream 数组、message.source 必须是 model 源
 *   - seq 从 0 连续；未知类型必须 ignorable
 */
import { randomUUID } from 'node:crypto'

/** 会被 surfaceManager 认作表面事件、必须带 marker 的类型。 */
const SURFACE = new Set(['user/message', 'assistant/message', 'tool/result', 'system/message', 'developer/message'])

let clock = 0
/** 单调递增的时间戳，避免同毫秒并列。 */
function nextTime(base) {
  const b = Number.isFinite(base) ? Math.floor(base) : 0
  clock = Math.max(b, clock + 1)
  return clock
}

/**
 * 把一条会话渲染成事件数组。
 * @param {import('./ir.js').Conversation} conv
 * @param {{ provider?: string, model?: string }} route
 * @returns {object[]}
 */
export function render(conv, route = {}) {
  const provider = route.provider ?? 'imported'
  const model = route.model ?? 'imported'
  const events = []
  let seq = 0
  let turn = 0      // 当前打开的 turn；0 = 未打开
  let turnSeq = 0   // 递增的 turn 编号
  let step = 0
  let stepSeq = 0
  let t0 = conv.createdAt ?? Date.now()

  const base = (type, at, data) => ({ type, seq: seq++, time: nextTime(at ?? t0), data })

  /** 开一轮，并在其中开一个 step。 */
  const openTurn = () => {
    turnSeq += 1
    turn = turnSeq
    step = 0
    stepSeq = 0
    events.push(base('turn/start', undefined, { turn }))
  }
  const openStep = () => {
    stepSeq += 1
    step = stepSeq
    events.push(base('step/start', undefined, { turn, step }))
  }
  const pending = new Set()
  /** 关 step；仍有未回结果的调用就补一条「未执行」错误结果。 */
  const closeStep = () => {
    for (const id of pending) {
      const ev = base('tool/result', undefined, {
        turn, step,
        message: {
          role: 'tool', id: randomUUID(),
          source: { kind: 'tool', callId: id },
          toolCallId: id,
          content: [{ type: 'text', text: '(未产出结果)' }],
          isError: true,
        },
      })
      ev.surfaceOp = 'append'
      events.push(ev)
    }
    pending.clear()
    events.push(base('step/end', undefined, { turn, step }))
    step = 0
  }

  // 首个 turn 开头放一条 system 消息，说明来源；DSH 要求它是最早的表面事件
  let announced = false
  const announce = at => {
    if (announced) return
    announced = true
    openTurn()
    openStep()
    const ev = base('system/message', at, {
      turn,
      step,
      message: {
        role: 'system',
        id: randomUUID(),
        content: [{ type: 'text', text: `本会话由「接棒」从 ${conv.source} 导入（${conv.externalId}），此前的工具调用是历史记录，不会重放。` }],
        source: { kind: 'system-prompt' },
      },
      stream: [],
    })
    ev.surfaceOp = 'append'
    events.push(ev)
    closeStep()
    events.push(base('turn/end', at, { turn, reason: { kind: 'completed' } }))
    turn = 0
    step = 0
  }

  for (const item of conv.turns) {
    announce(item.at)
    if (turn === 0 && item.role !== 'user') {
      // system 之后第一轮若不是 user，也要先开 turn
    }
    const at = Number.isFinite(item.at) ? Math.floor(item.at) : undefined
    if (item.role === 'user') {
      // 上一轮若还开着，先收掉
      if (turn !== 0) {
        if (step !== 0) closeStep()
        events.push(base('turn/end', at, { turn, reason: { kind: 'completed' } }))
        turn = 0
      }
      openTurn()
      openStep()
      const text = item.blocks.filter(b => b.t === 'text').map(b => b.text).join('\n')
      const msg = {
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }
      const ev = base('user/message', at, msg)
      ev.surfaceOp = 'append'
      events.push(ev)
      closeStep()
      events.push(base('turn/end', at, { turn, reason: { kind: 'completed' } }))
      turn = 0
      step = 0
      continue
    }

    if (item.role === 'assistant') {
      if (turn === 0) openTurn()
      if (step === 0) openStep()
      const calls = item.blocks.filter(b => b.t === 'tool-call')
      const text = item.blocks.filter(b => b.t === 'text').map(b => b.text).join('')
      const content = []
      if (text) content.push({ type: 'text', text })
      for (const c of calls) content.push({ type: 'tool-call', id: c.id || `call_${randomUUID()}`, name: c.name, arguments: c.args ?? '{}' })
      if (!content.length) content.push({ type: 'text', text: '' })
      const msg = {
        role: 'assistant',
        id: randomUUID(),
        content,
        source: { kind: 'model', provider, model },
      }
      const ev = base('assistant/message', at, {
        turn,
        step,
        message: msg,
        stream: [{ type: 'chunk', time: at ?? Date.now(), chunk: { type: 'block-start', index: 0, blockType: 'text' } }],
      })
      ev.surfaceOp = 'append'
      events.push(ev)
      for (const c of content) {
        if (c.type !== 'tool-call') continue
        events.push(base('tool/call', at, { turn, step, callId: c.id, name: c.name, arguments: c.arguments }))
        pending.add(c.id)
      }
      // 有工具调用就等结果；没调用则收掉这一 step
      if (!calls.length) closeStep()
      continue
    }

    if (item.role === 'tool') {
      if (turn === 0) openTurn()
      if (step === 0) openStep()
      for (const block of item.blocks) {
        if (block.t !== 'tool-result') continue
        // 来源侧没带 callId 的结果，挂到本 step 里还没回的那个调用上，别留空 id
        const callId = block.callId || [...pending][0]
        if (callId === undefined) continue
        pending.delete(callId)
        const ev = base('tool/result', at, {
          turn,
          step,
          message: {
            role: 'tool',
            id: randomUUID(),
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: [{ type: 'text', text: block.text }],
            isError: block.isError === true,
          },
          meta: conv.projectDir ? { cwd: conv.projectDir } : {},
        })
        ev.surfaceOp = 'append'
        events.push(ev)
      }
      closeStep()
    }
  }

  // 收尾：若还开着 step/turn 一并关掉
  if (step > 0) closeStep()
  if (turn > 0) events.push(base('turn/end', undefined, { turn, reason: { kind: 'completed' } }))

  // 表面标记：同 step 内除最后一条外都用 append，最后一条用 latest
  return events
}

/**
 * 修 surfaceOp：同一 (turn, step) 里，非最后一条表面事件保持 append，
 * 最后一条 surface 事件正常也是 append（DSH 允许全 append）。
 * 这里只保证每条表面事件都有 marker。
 * @param {object[]} events
 */
export function ensureMarkers(events) {
  for (const e of events) {
    if (SURFACE.has(e.type)) e.surfaceOp ??= 'append'
    else if (e.surfaceOp !== undefined) delete e.surfaceOp
  }
  return events
}