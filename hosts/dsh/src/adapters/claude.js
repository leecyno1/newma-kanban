/**
 * Claude Code 适配器（只读）。布局 `~/.claude/projects/<cwd 编码>/<uuid>.jsonl`，
 * 与 Qoder 同构，复用 jsonl-agent 工厂；标题记录为 summary（策展标题，优先于首条提问）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createJsonlAdapter, shellQuote } from './jsonl-agent.js'

const { adapter, readMeta } = createJsonlAdapter({
  id: 'claude',
  label: 'Claude Code',
  root: join(homedir(), '.claude', 'projects'),
  resume: (id, cwd) => `cd ${shellQuote(cwd)} && claude --resume ${id}`,
  prompt: { type: 'summary', field: 'summary', prefer: true },
})

export { adapter, readMeta }
export default adapter