# DSH 宿主插件

以迁移包根目录的 [AGENTS.md](../../AGENTS.md) 为准。`src/index.js` 为宿主注册和路由，`src/client.js` 为界面，`src/kanban.js` 为统一看板连接，`src/transfers.js` 为交接记录。保留旧包 ID、路由和显式确认；日用 profile 不自动挂载或重启。由根目录 `npm run test:dsh` 跑安全回归；真实接棒与回填在隔离 profile 单独验收。
