/**
 * Qoder 适配器（只读）。Qoder 是 Claude Code 的 fork，jsonl 布局与记录同构，
 * 复用 jsonl-agent 工厂；标题记录为 last-prompt。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createJsonlAdapter, shellQuote } from './jsonl-agent.js'

const { adapter, readMeta } = createJsonlAdapter({
  id: 'qoder',
  label: 'Qoder',
  root: join(homedir(), '.qoder', 'projects'),
  resume: (id, cwd) => `cd ${shellQuote(cwd)} && qoder -r ${id}`,
  prompt: { type: 'last-prompt', field: 'lastPrompt' },
})

export { adapter, readMeta }
export default adapter