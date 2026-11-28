# newma看板

按项目或进度查看跨 Agent 会话与任务，并从看板回到原会话。开发时打开本目录下的 `kanban.code-workspace`。开发与数据边界见 [AGENTS.md](AGENTS.md)。

- [Newma 原生版与下载](https://github.com/leecyno1/newma-kanban/releases)
- [DSH 插件与安装说明](hosts/dsh/README.md)
- DSH 客户端中启用「自定义插件索引」，在「发现」中添加 [Newma 发布索引](https://raw.githubusercontent.com/leecyno1/newma-kanban/main/dsh-market-index.json)。

| 目录 | 维护内容 |
| --- | --- |
| `modules/workflow-center` | 看板、对话、原生终端、工程工具、业务后端、测试及固定的 Desk SDK/Contracts/主题包。保留独立工程中共用的工作流代码，不复制 Desk 里的第二份前端。 |
| `hosts/dsh` | DSH 插件入口、宿主嵌入、接棒／交棒和安全自测。旧矩阵保留为**现有兼容回退**，不是第二个开发主线。 |
| `scripts/serve-kanban-local.py`、`services/` | 原 Desk 本机 Gateway 装配和相关源码、可选语言服务与终端画面。不是完整 Desk API 或 Shell。 |
| `mods/workflow-sessions`、`integrations/` | Desk 声明与桥接参考，既有 Newma WebUI 会话桥及测试。完整宿主需另行安装，不把这些文件当独立宿主。 |
| `src/`、`tests/` | 工作区命令、只读合并预览及跨宿主回归。 |

## 安装、构建与测试

先安装 Node 22.13+（或更高 LTS）、npm、Python 3.12+ 与 uv。DSH 的独立依赖使用 pnpm 10；真实宿主和 Agent CLI 按新电脑需求另装、重新登录。不复制旧机的 `node_modules` 或虚拟环境，用以下锁文件重建：

```sh
npm ci
npm --prefix modules/workflow-center ci
pnpm --dir hosts/dsh install --frozen-lockfile
uv sync --project modules/workflow-center/backend --python 3.12 --frozen --extra test --extra local-sessions

npm run status
npm test
npm run test:core
npm run test:integration
npm run test:dsh
npm run test:webui
npm run typecheck
npm run build:sessions
```

纯看板启动不需要完整 Desk、不启动模型，默认只读原端会话（看板自身整理仍写入指定任务库）。在本目录执行：

```sh
mkdir -p runtime/local
modules/workflow-center/backend/.venv/bin/python -m newma_workflow.workflow_runtime.local_sessions \
  --frontend-dist modules/workflow-center/dist-sessions --port 18989 \
  --tasks-path runtime/local/tasks.sqlite3 --receipts-path runtime/local/receipts.sqlite3
```

打开 `http://127.0.0.1:18989/mod-runtime/workflow-center/?workspace=sessions&source=local`。单独打开页面要点一次「连接本机」；Desk／DSH 嵌入走已绑定的宿主握手。旧机如仍占 18989，预览另选端口并同步 URL。首次看板数据库为空；连接后只读取新机已有的支持来源。

核心目录内的 `npm run sessions:local` 也默认关闭原会话回复。验收真实续聊时，用可丢弃的项目和会话，显式传入 `-- --enable-replies` 并指定临时任务库和回执库。

## 接回运行能力

- **本机 Gateway**：只看会话时用上面的简版。需要执行任务时，停止自己启动的简版服务或另选端口；先运行 `uv sync --project services/api --python 3.12 --frozen --extra test`，再用 `services/api/.venv/bin/python scripts/serve-kanban-local.py --help` 核对参数。至少要有一个受支持的 CLI。下例不自动运行模型，也不开原会话回复、工程编辑或终端；用户仍可显式发起新的执行任务。允许新任务与允许写回原会话是两回事。

```sh
services/api/.venv/bin/python scripts/serve-kanban-local.py \
  --workflow-root modules/workflow-center --frontend-dist modules/workflow-center/dist-sessions \
  --tasks-path runtime/local/tasks.sqlite3 --receipts-path runtime/local/receipts.sqlite3 \
  --gateway-path runtime/local/gateway.sqlite3 --targets config/targets.example.json --port 18989
```

- **DSH**：按[插件安装说明](hosts/dsh/README.md)安装。v0.3.1 起默认尝试上面的本机 URL，使用其他端口或路径时在「看板设置」填写。默认不打开自动／定时交棒。插件依赖宿主注入的 DSH UI 模块。支持原生列表和导航的 DSH 宿主会在内嵌五列看板显示最近更新的 500 条「本机 DSH」会话，可按项目或来源筛选并打开原会话。当前接棒协议只能定位默认数据目录中的 Codex 和 OpenCode 会话。从自定义目录读取的会话仍可在原工具继续。
- **Desk / Newma WebUI**：使用完整宿主，复用 `workflow-sessions` 与既有连接桥。Desk 模组前端以 `VITE_LOCAL_SESSIONS_ORIGIN=http://127.0.0.1:18989` 构建为外层入口，内层由上面的本机服务提供；不把内层 URL 当成云端动作。Newma 同机回环／CSP 和右侧面板协议见 [宿主协议参考](integrations/newma-webui/README.md)。
- **可选依赖**：终端画面和工程语言服务分别在 `services/terminal-screen`、`services/language-server` 下运行 `npm ci`。持久终端需要新机的 tmux；Hermes/OpenCode/OpenClaw 等运行环境和提供方凭据自行装配，不启用即不需要。

Gateway 定向验收（合成会话与临时数据库，不调用真实模型）：

```sh
(cd services/api && PYTHONPATH=../../modules/workflow-center/backend \
  .venv/bin/python -m pytest -q tests/agent_gateway/test_kanban_gateway_stream.py)
```
