import { readFile } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { planBoardMerge } from './board-merge.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const config = JSON.parse(await readFile(resolve(root, 'workspace.json'), 'utf8'))
const core = resolve(root, config.core), dsh = resolve(root, config.dsh), desk = resolve(root, config.desk)
const run = (command, args, cwd) => new Promise((done, reject) => {
  const child = spawn(command, args, { cwd, stdio: 'inherit', shell: false })
  child.once('error', reject)
  child.once('exit', (code, signal) => code === 0 ? done() : reject(new Error(`${command} 未通过（${signal || code}）`)))
})
const command = process.argv[2] || 'status'
try {
  if (command === 'status') {
    for (const path of [core, dsh]) await readFile(resolve(path, 'package.json'), 'utf8')
    console.log(JSON.stringify({ name: config.name, core, dsh, runtime: config.runtime, hosts: config.hosts,
      note: '源码工作区已归一；不是已加载或已发布的证明；旧入口保留兼容' }, null, 2))
  } else if (['typecheck', 'build', 'build:standalone', 'build:sessions', 'test:core'].includes(command)) {
    const script = { 'build:sessions': 'sessions:build', 'test:core': 'test' }[command] || command
    if (process.platform === 'win32') {
      // Invoke npm's JavaScript entry point directly; npm.cmd requires a shell.
      const npm = process.env.npm_execpath || resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
      await run(process.execPath, [npm, 'run', script], core)
    } else {
      await run('npm', ['run', script], core)
    }
  } else if (command === 'test:integration') {
    await run(process.execPath, [resolve(desk, 'node_modules/vitest/vitest.mjs'), 'run', '--config', resolve(root, 'tests/desk-integration.config.mjs')], desk)
  } else if (command === 'test:dsh') {
    for (const test of ['titletest', 'settingstest', 'boardtest', 'boardpagetest', 'clienttest', 'kanbantest']) {
      await run(process.execPath, [`tools/${test}.mjs`], dsh)
    }
  } else if (command === 'merge:preview') {
    const [boardPath, snapshotPath] = process.argv.slice(3)
    if (!boardPath || !snapshotPath) throw new Error('用法：npm run merge:preview -- <DSH看板JSON> <Kanban快照JSON>（只读，不应用）')
    const board = JSON.parse(await readFile(resolve(boardPath), 'utf8'))
    const snapshot = JSON.parse(await readFile(resolve(snapshotPath), 'utf8'))
    if (!Array.isArray(snapshot.tasks)) throw new Error('快照需要 tasks 数组')
    console.log(JSON.stringify(planBoardMerge(board, snapshot.tasks), null, 2))
  } else throw new Error('未知操作：' + command)
} catch (error) { console.error(error.message); process.exitCode = 1 }
