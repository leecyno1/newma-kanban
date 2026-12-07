/**
 * Claude Code 写入器：IR → Claude Code 会话文件。复用 jsonl-write 工厂（根 ~/.claude/projects）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createJsonlWriter, encodeDir } from './jsonl-write.js'

const { write, prepare } = createJsonlWriter({ root: join(homedir(), '.claude', 'projects'), model: 'claude-sonnet-4-5', version: '1.0.0' })

export { write, prepare, encodeDir }