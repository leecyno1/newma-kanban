/**
 * 看板状态自审：HandoffBoard 手动 lane/disposition 持久化与非法值过滤，
 * 以及 getBoard/setBoard 端口分发。
 *
 * 用法：node tools/boardtest.mjs
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HandoffBoard, LANES } from '../src/board.js'
import { invoke } from '../src/index.js'

let fail = 0
const ok = (l, c, x = '') => { console.log(`${c ? '✓' : '✗'} ${l}${x ? ' ' + x : ''}`); if (!c) fail++ }

const dir = await mkdtemp(join(tmpdir(), 'handoff-board-'))
const file = join(dir, 'b.json')
try {
  const b = new HandoffBoard(file)
  ok('默认空看板', Object.keys(b.get().lanes).length === 0)
  ok('lane 含五进度', JSON.stringify(LANES) === JSON.stringify(['todo', 'incomplete', 'running', 'review', 'done']))
  b.setLane('codex:a', 'running')
  b.setLane('qoder:b', 'done')
  ok('setLane 生效', b.get().lanes['codex:a'] === 'running' && b.get().lanes['qoder:b'] === 'done')
  b.setLane('codex:a', 'bogus')
  ok('非法 lane 清除手动覆盖', b.get().lanes['codex:a'] === undefined)
  b.setDisposition('codex:c', 'archive')
  ok('setDisposition 生效', b.get().disposition['codex:c'] === 'archive')
  const b2 = new HandoffBoard(file)
  ok('持久化重载', b2.get().lanes['qoder:b'] === 'done' && b2.get().disposition['codex:c'] === 'archive')
  const got = await invoke({}, 'getBoard', {}, undefined, b2)
  ok('invoke getBoard', got.lanes['qoder:b'] === 'done')
  const set = await invoke({}, 'setBoard', { key: 'dsh:d', lane: 'review' }, undefined, b2)
  ok('invoke setBoard lane', set.lanes['dsh:d'] === 'review')
  const set2 = await invoke({}, 'setBoard', { key: 'dsh:d', disposition: 'trash' }, undefined, b2)
  ok('invoke setBoard disposition', set2.disposition['dsh:d'] === 'trash')
  const set3 = await invoke({}, 'setBoard', { key: 'dsh:d', name: '我的会话' }, undefined, b2)
  ok('invoke setBoard name', set3.names['dsh:d'] === '我的会话')
  const b3 = new HandoffBoard(file)
  ok('自定义名持久化', b3.get().names['dsh:d'] === '我的会话')
  b3.setName('dsh:d', '')
  ok('空名清除自定义', b3.get().names['dsh:d'] === undefined)
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(`\n失败 ${fail}`)
process.exit(fail ? 1 : 0)