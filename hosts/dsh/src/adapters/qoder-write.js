/**
 * Qoder 写入器：IR → Qoder 会话文件。复用 jsonl-write 工厂（根 ~/.qoder/projects）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createJsonlWriter, encodeDir } from './jsonl-write.js'

const { write, prepare } = createJsonlWriter({ root: join(homedir(), '.qoder', 'projects'), model: 'kmodel_latest', version: '1.1.81' })

export { write, prepare, encodeDir }