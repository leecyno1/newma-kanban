import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const json = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'))

test('the native project exports all 12 Mods and preserves the board host contract', async () => {
  const [manifests, project, board] = await Promise.all([
    json('../modules/workflow-center/integrations/newma-desk/manifests.json'),
    json('../modules/workflow-center/project-export.json'),
    json('../mods/workflow-sessions/mod.json'),
  ])
  const ids = manifests.map(manifest => manifest.id)
  assert.equal(ids.length, 12)
  assert.equal(new Set(ids).size, 12)
  assert.deepEqual(project.modIds, ids)
  const sessions = manifests.find(manifest => manifest.id === board.id)
  assert.equal(sessions.version, board.version)
  for (const key of ['permissions', 'actions', 'navigation', 'compatibility']) {
    assert.deepEqual(sessions[key], board.manifest[key], key)
  }
})
