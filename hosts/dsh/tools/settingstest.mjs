/**
 * 设置与自动交棒自审：HandoffSettings 持久化/默认/目标映射/非法值 sanitize，
 * 以及 getSettings/setSettings 端口分发。
 *
 * 用法：node tools/settingstest.mjs
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HandoffSettings } from '../src/settings.js'
import { invoke } from '../src/index.js'

let fail = 0
const ok = (l, c, x = '') => { console.log(`${c ? '✓' : '✗'} ${l}${x ? ' ' + x : ''}`); if (!c) fail++ }

const dir = await mkdtemp(join(tmpdir(), 'handoff-set-'))
const file = join(dir, 's.json')
try {
  const s = new HandoffSettings(file)
  ok('默认 autoHandoff 关', s.get().autoHandoff === false)
  ok('默认 both → codex+qoder', JSON.stringify(s.targets()) === JSON.stringify(['codex', 'qoder']))
  s.set({ autoHandoff: true, autoTargets: 'qoder', intervalMinutes: 15 })
  ok('set 生效', s.get().autoHandoff === true && s.get().autoTargets === 'qoder')
  ok('qoder → [qoder]', JSON.stringify(s.targets()) === JSON.stringify(['qoder']))
  const s2 = new HandoffSettings(file)
  ok('持久化重载', s2.get().autoHandoff === true && s2.get().intervalMinutes === 15)
  s2.set({ autoTargets: 'bogus', intervalMinutes: -5, autoHandoff: 'yes' })
  ok('非法目标回退 both', s2.get().autoTargets === 'both', s2.get().autoTargets)
  ok('非法间隔钳到 ≥1', s2.get().intervalMinutes >= 1, String(s2.get().intervalMinutes))
  ok('布尔字段归一', typeof s2.get().autoHandoff === 'boolean')
  const got = await invoke({}, 'getSettings', {}, s2)
  ok('invoke getSettings', got.autoHandoff === s2.get().autoHandoff)
  const set = await invoke({}, 'setSettings', { scheduledHandoff: true }, s2)
  ok('invoke setSettings', set.scheduledHandoff === true)
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(`\n失败 ${fail}`)
process.exit(fail ? 1 : 0)