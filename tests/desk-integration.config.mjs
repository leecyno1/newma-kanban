import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const config = JSON.parse(readFileSync(resolve(workspace, 'workspace.json'), 'utf8'))
const coreRequire = createRequire(resolve(workspace, config.core, 'package.json'))
export default {
  root: resolve(workspace, config.desk),
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: { '@newma-desk/mod-sdk': coreRequire.resolve('@newma-desk/mod-sdk') },
  },
  test: {
    server: { deps: { inline: ['streamdown', '@newma-desk/mod-sdk'] } },
    include: [
      'tests/unit/desk-kanban.test.tsx', 'tests/unit/session-board-host.test.tsx',
      'tests/unit/kanban-host.test.ts', 'tests/unit/kanban-dsh-panel.test.tsx',
      'tests/unit/kanban-handoff.test.tsx',
      'tests/unit/task-board-performance.test.tsx', 'tests/unit/task-board-live.test.tsx',
      'tests/unit/task-board-grouping.test.tsx',
      'tests/unit/task-board-host-read.test.tsx',
      'tests/unit/local-board-host.test.tsx',
      'tests/unit/task-board-filters.test.tsx', 'tests/unit/task-result-notices.test.tsx',
      'tests/unit/model-picker.test.tsx', 'tests/unit/local-conversation-panel.test.tsx',
      'tests/unit/statusline-history-page.test.tsx', 'tests/unit/task-proposal-import.test.tsx',
    ],
    maxWorkers: 2,
  },
}
