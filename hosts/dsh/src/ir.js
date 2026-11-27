/**
 * 统一的中间表示（IR）。
 *
 * 所有来源都先转成这套结构，再谈显示或回写。适配器只做纯函数转换，
 * 不碰 IO——这条线照 cc-switch 的架构抄。
 */

/** 一条内容块。`injected` 的消息不参与标题生成，回写时也不重复注入。 */
export const BLOCK = Object.freeze({
  text: 'text',
  thinking: 'thinking',
  toolCall: 'tool-call',
  toolResult: 'tool-result',
})

/**
 * @typedef {{ t: 'text', text: string }} TextBlock
 * @typedef {{ t: 'thinking', text: string }} ThinkingBlock
 * @typedef {{ t: 'tool-call', id: string, name: string, args: string }} ToolCallBlock
 * @typedef {{ t: 'tool-result', callId: string, text: string, isError: boolean }} ToolResultBlock
 * @typedef {TextBlock | ThinkingBlock | ToolCallBlock | ToolResultBlock} Block
 */

/**
 * @typedef {object} Turn
 * @property {number} at      毫秒时间戳
 * @property {'user'|'assistant'|'tool'} role
 * @property {Block[]} blocks
 * @property {boolean} injected 上下文注入（非用户亲笔）
 */

/**
 * @typedef {object} Conversation
 * @property {string} source      来源标识
 * @property {string} externalId  来源侧稳定 id
 * @property {string} [projectDir]
 * @property {number} [createdAt]
 * @property {string} [title]
 * @property {Turn[]} turns
 */

/**
 * 适配器契约。`write` 可选——只读来源不实现它。
 *
 * @typedef {object} Adapter
 * @property {string} id
 * @property {string} label
 * @property {() => string[]} roots            会话根目录
 * @property {() => Promise<import('./ir.js').SessionRef[]>} list  轻量列举，不解析全文
 * @property {(path: string) => Promise<Conversation>} read         解析单个会话
 * @property {(conv: Conversation) => Promise<{ path: string }>=} write  可选：写回
 */

/**
 * 列举结果里的一行。
 *
 * @typedef {object} SessionRef
 * @property {string} source
 * @property {string} externalId
 * @property {string} path
 * @property {string} [title]
 * @property {string} [projectDir]
 * @property {number} [updatedAt]
 */

/** 按 id 找适配器。 */
export function createRegistry(adapters) {
  const byId = new Map(adapters.map(a => [a.id, a]))
  return {
    ids: () => [...byId.keys()],
    get: id => byId.get(id),
    all: () => [...byId.values()],
  }
}
/**
 * 按轮次要害字段去重：同一 (角色, 时间, 首个块的指纹) 只留一条。
 * 分页重叠、重复导入、源侧重写都会造成重复，这里统一挡掉。
 * @param {Turn[]} turns
 * @returns {Turn[]}
 */
export function dedupe(turns, keep = 2) {
  const seen = new Map()
  const out = []
  for (const t of turns) {
    const first = t.blocks[0]
    const head = first ? (first.text ?? first.id ?? first.callId ?? '').slice(0, 80) : ''
    const key = `${t.role}\u0000${t.at}\u0000${head}`
    const n = seen.get(key) ?? 0
    // 同秒同文偶有真重复，最多留 `keep` 条
    if (n >= keep) continue
    seen.set(key, n + 1)
    out.push(t)
  }
  return out
}
