import { execFile } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)

test('the Windows workspace command uses the invoking npm script from paths with spaces', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'newma npm '))
  try {
    const npm = join(temp, 'npm-cli.js')
    await writeFile(npm, 'console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }))')
    const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
    const asWindows = 'data:text/javascript,Object.defineProperty(process,"platform",{value:"win32"})'
    const { stdout } = await exec(process.execPath, ['--import', asWindows, cli, 'typecheck'], {
      env: { ...process.env, npm_execpath: npm },
    })
    const result = JSON.parse(stdout)
    assert.deepEqual(result.args, ['run', 'typecheck'])
    const expected = fileURLToPath(new URL('../modules/workflow-center', import.meta.url))
    assert.equal(await realpath(result.cwd), await realpath(expected))
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
