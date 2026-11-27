/**
 * 会话标题兜底：识别注入上下文，取首条真实人类提问做列表标题；
 * 都没有时用「项目名 · 短ID」代替裸 UUID。codex/qoder 的存储里没有
 * 用户自定义会话名（DSH 有 session/title 事件），这是可读的最佳代理。
 */
import { basename } from 'node:path'
import { clip } from './read.js'

/**
 * 判断一段用户文本是否是注入上下文（AGENTS.md / 环境 / 插件清单等），而非真实提问。
 * @param {string} text 用户消息文本
 * @returns {boolean} 是注入或空文本返回 true
 */
export function isInjectedText(text) {
  const s = String(text ?? '').trim()
  if (!s) return true
  if (/^#\s*AGENTS\.md\b/i.test(s)) return true
  if (/^你是\s*Newma[-\s]Desk\s*为当前\s*Mod\s*选择的本机\s*Agent[。.!！\s]/i.test(s)) return true
  // 任意 XML 标签开头（<recommended_plugins> / <environment_context> / <INSTRUCTIONS> 等）都是注入上下文
  if (/^<\s*[a-zA-Z_][\w.-]*\s*>/.test(s)) return true
  if (/Here is a list of plugins\b/i.test(s)) return true
  return false
}

/**
 * 把首条真实提问清洗成可读标题：image_gen 等包装文本取 TASK 后的实际规格，
 * 去掉引导语，压缩空白并截断。
 * @param {string} text 原始提问文本
 * @returns {string} 可读标题
 */
export function displayTitle(text) {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim()
  const m = /TASK:\s*(.+)$/i.exec(s)
  if (m) s = m[1].trim()
  const pm = /PROMPT:\s*(.+)$/i.exec(s)
  if (pm) s = pm[1].trim()
  s = s.replace(/^Generate an image with the spec below[,，.]?\s*/i, '')
  s = s.replace(/^then verify[^:]*:\s*/i, '')
  s = s.replace(/^then save to disk[.。]?\s*/i, '')
  return clip(s)
}

/**
 * 取候选文本里第一个真实提问做标题。
 * @param {Iterable<string>} texts 候选用户文本（按出现顺序）
 * @returns {string|undefined} 截断后的标题；全为注入时返回 undefined
 */
export function firstRealPrompt(texts) {
  for (const t of texts) if (!isInjectedText(t)) return displayTitle(t)
  return undefined
}

/**
 * 无真实提问时的可读兜底标题。
 * @param {string|undefined} projectDir 项目目录
 * @param {string} id 会话外部 id
 * @returns {string} 「项目名 · 短ID」，无项目名时退化为短ID
 */
export function fallbackTitle(projectDir, id) {
  const base = basename(String(projectDir ?? '').replace(/\/+$/, ''))
  const short = String(id ?? '').slice(0, 8)
  if (base && short) return `${base} · ${short}`
  return base || short || '未命名会话'
}
