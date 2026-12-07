# newma看板

按项目、进度或优先级四象限查看跨 Agent 会话与任务，并从看板回到原会话。开发时打开本目录下的 `kanban.code-workspace`。开发与数据边界见 [AGENTS.md](AGENTS.md)。

- [Newma 原生版 0.4.1](https://github.com/leecyno1/newma-kanban/releases/tag/newma-v0.4.1) 提供预构建看板和 Python 3.12+ 后端。现有安装升级时，沿用原任务库、回执库路径和端口。
- [DSH 插件与安装说明](hosts/dsh/README.md)
- [Hermes Desktop 本地候选插件与加载说明](integrations/hermes-desktop/README.md)
- 在 DSH 插件市场的「发现」中选择 `global`，搜索 `newma-kanban-dsh` 安装。也可在启用「自定义插件索引」后添加 [Newma 发布索引](https://raw.githubusercontent.com/leecyno1/newma-kanban/main/dsh-market-index.json)。

| 目录 | 维护内容 |
| --- | --- |
| `modules/workflow-center` | 看板、对话、原生终端、工程工具、业务后端、测试及固定的 Desk SDK/Contracts/主题包。保留独立工程中共用的工作流代码，不复制 Desk 里的第二份前端。 |
| `hosts/dsh` | DSH 插件入口、宿主嵌入、接棒／交棒和安全自测。旧矩阵保留为**现有兼容回退**，不是第二个开发主线。 |
| `scripts/serve-kanban-local.py`、`services/` | 原 Desk 本机 Gateway 装配和相关源码、可选语言服务与终端画面。不是完整 Desk API 或 Shell。 |
| `mods/workflow-sessions`、`integrations/` | Desk 声明与桥接参考，既有 Newma WebUI 会话桥及测试。完整宿主需另行安装，不把这些文件当独立宿主。 |
| `src/`、`tests/` | 工作区命令、只读合并预览及跨宿主回归。 |

## 进度与搜索

首次读到缺少执行凭据的历史会话进入「未完成」。Qoder 卡已经进入「进行中」后，超过两分钟未收到新事件且仍无结束记录，会保留所在列，显示「运行状态待核验」及最后活动时间。只有本轮返回结果才进入「待确认」并可确认完成。上一轮的回执即使迟到，也不会触发新结果提醒。中断后回到「未完成」。看板已观察到 Claude 从运行转为空闲时，后续暂时读不到状态仍保留「待确认」。
搜索支持用空格组合多个关键词，例如 `FOF Qoder` 可分别匹配标题与来源。项目目录末尾多一个分隔符仍属于同一个项目，大小写不同的路径保留原有区分。

## 四象限评估

- **重要性看影响。** 如果任务不做，关键交付、用户使用、数据安全或关键下游会受到明显影响，判为「重要」。确认影响局限在局部、可逆的改进时，判为「一般」。
- **紧急性看延迟。** 如果等到下一次处理就会错过最晚开工时间、延长实际阻塞或让损失扩大，判为「紧急」。有明确余量或替代方案可以安全等到下一次处理时，判为「缓和」。估算最晚开工时间时，把处理和验收所需的时间一起从截止点倒推。
- 分别确认两轴。任一项待判断，卡片留在「未评估」。可在卡片菜单评估，或拖入目标象限。简单和复杂是可选标记，原进度、审批和运行状态仍按已有规则同步。评估保存在看板任务库。由 DSH 宿主直接提供的只读原生卡可从「未评估」打开原会话，评估入口暂不可用。
- 当前筛选只命中未评估卡时自动展开列表，可用「保存并评下一张」连续整理。四象限的默认任务范围隐藏已完成卡，点「显示已完成」后仍需处理的卡排在前面。筛选只命中已完成任务时，搜索框旁可直接打开唯一结果；有多条时可展开查看，保留关键词和筛选条件。按项目、按进度仍可直接查看已完成卡。
- 评估可选填判断依据和复核日期。到达本地复核日期，或已评估的会话进入可识别的新一轮时，卡片显示「待复核」并保留上次象限。手工任务在排队时修改优先级，首次实际开工时仍会提示复核。历史评估缺少可比较的轮次时继续按日期提醒。点击工具栏的「待复核」集中筛选，先显示复核日期最早的卡片。点击卡片上的「待复核」可直接打开评估，按需清除或重设日期。编辑期间发现轮次变化或有其他地方修改评估时，弹窗保留草稿并要求确认。

## 桌面测试 Agent 任务提案

在当前源码构建的本机看板，打开一张手动创建、可编辑的任务。在「导入 Agent 提案 → 给 Agent 的提案模板」点「复制模板」，把模板和修改要求交给 Agent。将 Agent 回答中的完整 JSON（也接受单个 JSON 代码块）粘回面板。点「预览变更」检查每项旧值与新值，再点「确认写入当前任务」。刷新并重新连接，展开「任务需求」可复核正文。

```json
{
  "kind": "kanban.task.edit.v1",
  "boardId": "复制模板中的任务库 ID",
  "taskId": "复制模板中的任务 ID",
  "revision": 1,
  "changes": {
    "title": "验证桌面提案导入",
    "description": "刷新后仍可读到本条验收要求。"
  }
}
```

kind、boardId、taskId 和整数 revision 沿用当前卡模板。changes 至少含一个有实际变更的字段，可选 title（240）、description（16000）、project（500）、tool（看板支持的 Agent ID）和 model（200）。值均为字符串，长度上限以字符计，首尾空白会清理。原生会话卡沿用既有只读需求规则。遇到旧版本，刷新后取新模板重新预览。写入响应丢失或回读不一致时，可点「仅回读核验」。

在看板仓根目录运行以下命令可重开隔离桌面测试。启动后将日志给出的回环地址加上 `/mod-runtime/workflow-center/?workspace=sessions&source=local`，打开后点「连接本机 → 新建任务」。测试结束用 Ctrl+C 停止服务。

```sh
npm run build:sessions
test_dir=$(mktemp -d)
mkdir -p "$test_dir/home"
env -i PATH="$PATH" HOME="$test_dir/home" modules/workflow-center/backend/.venv/bin/python \
  -m newma_workflow.workflow_runtime.local_sessions --frontend-dist modules/workflow-center/dist-sessions \
  --port 0 --tasks-path "$test_dir/tasks.sqlite3" --receipts-path "$test_dir/receipts.sqlite3"
```

## 安装、构建与测试

### Desk 的 macOS 运行包

Desk 本机看板的 macOS Apple 芯片发行候选是独立的 `.app`，内含 Python、前端和锁定依赖。正式包发布后，可从 Desk「插件商店 → newma看板」下载 ZIP。解压、打开「Newma 看板」，再回到 Desk 的「本机」。退出看板应用会关闭本机服务。默认使用 18990，任务和回执保存在当前账户的 `~/Library/Application Support/Newma Desk/local-kanban/data/`。DSH 的既有 18989 配置不需要变更。

更新时保留旧版应用和任务数据，退出旧版后再打开并排解压的新版。新版启动失败时退出新版、重新打开旧版，在 Desk 选择「重试」。只有已经验证能打开同一数据格式的版本才可这样回退。

构建机先生成下节的便携 ZIP，再用其 SHA-256 构建带版本号的应用。将已登记的 Developer ID Application 证书 SHA-1 和已配置的公证钥匙串凭据名称分别传给 `NEWMA_KANBAN_DEVELOPER_ID`、`NEWMA_KANBAN_NOTARY_PROFILE`。两个值均不设置时，生成只供本机验收的临时签名包。

```sh
sh scripts/build-macos-kanban-app.sh <便携包.zip> <SHA-256> 0.4.0 <新输出文件.zip>
sh tests/acceptance/macos-app-first-use.sh <新输出文件.zip>
```

正式发行还需在普通新账户中下载发行件、双击首开并完成一张待办。目前尚无已公证的 Desk macOS 运行包。

### macOS Apple 芯片免装 Python 候选

从本地候选 ZIP 解压后双击「启动看板.command」，再打开窗口中显示的地址。独立打开时点「连接本机」。DSH 使用默认的 18989 端口；需要换端口时，可以从终端给启动脚本传入端口号，再在 DSH「看板设置」中填入同一端口。任务和回执保存在当前账户的 `~/.local/state/newma-workflow/`。

在已按下方命令安装前端依赖的 macOS arm64 构建机上，运行 `uv python install 3.12.16`，再运行 `sh scripts/build-portable-sessions.sh <新输出文件.zip>`。脚本按后端锁文件打包依赖，生成只供本机验收的 ZIP。当前候选待完成正式签名和浏览器下载后的启动验收。

### 源码开发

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

可以在 [Codex 与 Claude Code 原生状态栏](integrations/cli-statusline/README.md) 添加当前会话的只读入口。

本地候选为 Windows PowerShell 提供下列启动命令。Windows 原生进程归属仍待接入，相关原会话操作维持只读。

```powershell
New-Item -ItemType Directory -Force runtime/local | Out-Null
uv run --project modules/workflow-center/backend --no-sync -- python -m newma_workflow.workflow_runtime.local_sessions --frontend-dist modules/workflow-center/dist-sessions --port 18989 --tasks-path runtime/local/tasks.sqlite3 --receipts-path runtime/local/receipts.sqlite3
```

核心目录内的 `npm run sessions:local` 也使用已准备的 uv 环境，并默认关闭原会话回复。验收真实续聊时，用可丢弃的项目和会话，显式传入 `-- --enable-replies` 并指定临时任务库和回执库。

在 Windows 的候选源码目录打开 PowerShell，执行下列命令验收独立看板首开。脚本使用临时目录、独立端口和合成历史，在连接现有浏览器时停下来让你检查空看板的五列和只读正文。

```powershell
npm ci
npm --prefix modules/workflow-center ci
uv sync --project modules/workflow-center/backend --python 3.12 --frozen --extra local-sessions
npm run build:sessions
uv run --project modules/workflow-center/backend --no-sync -- python tests/acceptance/standalone-first-use.py --browser
```

无人值守时可省略 `--browser`，脚本检查真实服务、构建资源、授权读取、跨进程回执锁及关闭后重启。原生 Windows 上通过时会输出 `PASS (win32)`。

用两台电脑同时验收首开和未发送草稿接续时，两端先按上面的命令准备同一候选构建。在 Mac 发送端运行以下命令，在 Windows 接收端把 `source` 改为 `receiver`。每端只在自己的现有浏览器打开脚本给出的本机地址。

```sh
uv run --project modules/workflow-center/backend --no-sync -- python tests/acceptance/standalone-first-use.py --browser --paired-draft source
```

两端各检查五个空进度列，再按终端提示打开同 ID、正文各异的合成会话。用两台电脑之间已有的方式传递完整测试副本。接收端核对确认前草稿为空，显式保存后在同一标签页重载，点「连接本机」并重开卡片，确认两行草稿逐字恢复。两端完成页面检查后各输入 `PASS`，脚本再核对原始历史未变、投递回执为零，以及原服务退出后可以重启。仅使用脚本打印的合成草稿。

在本地候选版中，如果卡片提示「检测到 Codex 后台服务，此会话的占用情况待核验」，可在原 Codex 窗口继续。若要在看板续聊已由该运行端加载的会话，启动本机服务时同时提供 `--enable-replies` 和 `--codex-socket <该运行端的本机套接字路径>`，并使用相同的 Codex 数据目录。看板会重新核对具体会话和轮次，再接受发送确认。「有进程关联」筛选会排除只有后台服务、归属尚未核实的卡。

## 接回运行能力

- **本机 Gateway**：只看会话时用上面的简版。需要执行任务时，停止自己启动的简版服务或另选端口；先运行 `uv sync --project services/api --python 3.12 --frozen --extra test`，再用 `services/api/.venv/bin/python scripts/serve-kanban-local.py --help` 核对参数。至少要有一个受支持的 CLI。下例不自动运行模型，也不开原会话回复、工程编辑或终端；用户仍可显式发起新的执行任务。允许新任务与允许写回原会话是两回事。

```sh
services/api/.venv/bin/python scripts/serve-kanban-local.py \
  --workflow-root modules/workflow-center --frontend-dist modules/workflow-center/dist-sessions \
  --tasks-path runtime/local/tasks.sqlite3 --receipts-path runtime/local/receipts.sqlite3 \
  --gateway-path runtime/local/gateway.sqlite3 --targets config/targets.example.json --port 18989
```

- **DSH**：按[插件安装说明](hosts/dsh/README.md)安装。v0.3.1 起默认尝试上面的本机 URL，使用其他端口或路径时在「看板设置」填写。默认不打开自动／定时交棒。插件依赖宿主注入的 DSH UI 模块。发行版 v0.3.1 提供最近更新的 500 条「本机 DSH」会话。同步构建本仓插件和本机看板后，可在原筛选栏搜索宿主目录中的更早会话，使用「加载更早的 DSH 会话」翻页，并打开对应原会话。搜索范围包括标题、项目名和项目路径。公开 0.3.1 的接棒入口只能定位默认目录。本地候选看板与插件配对后，支持从宿主已配置的 Codex、OpenCode 自定义目录接棒。同一 ID 在不同目录分别保留接棒记录，配置方法见插件安装说明。
- **通用 Hermes WebUI**：聊天侧栏可加载独立的只读会话看板扩展。[构建与宿主配置](integrations/hermes-webui/README.md)。
- **Desk / Newma WebUI**：使用完整宿主，复用 `workflow-sessions` 与既有连接桥。Desk 模组前端以 `VITE_LOCAL_SESSIONS_ORIGIN=http://127.0.0.1:18989` 构建为外层入口，内层由上面的本机服务提供；不把内层 URL 当成云端动作。Newma 同机回环／CSP 和右侧面板协议见 [宿主协议参考](integrations/newma-webui/README.md)。
- **可选依赖**：终端画面和工程语言服务分别在 `services/terminal-screen`、`services/language-server` 下运行 `npm ci`。持久终端需要新机的 tmux；Hermes/OpenCode/OpenClaw 等运行环境和提供方凭据自行装配，不启用即不需要。

### 本地候选版的 OpenCode 会话

同一个原生会话 ID 出现在两份 OpenCode 数据库时，看板分别保存进度、草稿和操作回执。旧版卡片保留原进度，原草稿留在旧卡。看到「此卡的 OpenCode 数据库未连接」时，用创建该卡的数据库重新连接。旧版回执如果还有未确认的操作，请先到原端核对，再在卡上选择「核验后解除等待」。确认只解除当前库的等待，旧回执仍可保留核查。

只看历史可以直接使用本机看板。要连接运行中的原端，Gateway 需要显式开启 `--enable-replies`、指定 `--opencode-live-url`，并通过环境提供认证。看板可以先启动，待 OpenCode 创建数据库后刷新即可读到会话。本地候选在 macOS 和 Ubuntu 24.04 上使用 `lsof` 核对原端连接与数据库。Linux 上首次连接可能要等服务端接收套接字；若无法核对，卡片仍可查看本机历史。要改用另一份数据库，请用对应数据目录重新启动自己的看板服务。

打开未记录数据库的 OpenCode 旧卡，点击「核对旧卡来源」，按项目、连接状态和数据库标识选择目标卡。同名或只有一个候选时，也需要自己选择。可将本标签页里的未发送草稿复制到目标卡的空输入框，或另行确认把旧卡的手动进度用于目标卡。已有草稿和手动进度各自保留，原卡的正文、进度和归档状态也会保留。

如果把 OpenCode 数据库移到新目录，请保留原看板任务库，用新目录启动本机服务，在原标签页重连。打开原位置的离线卡，点「核对搬家后的数据库」，核对当前连接和会话后选择目标。这里仅列出已连接且原生 ID 相同的其他来源卡。即使只有一张候选，也请确认连接的是你移动的那份库。草稿恢复需要原标签页和相同服务地址。

跨设备接续一段未发送的原会话草稿时，打开「会话设置 → 跨设备接续草稿」，复制草稿副本，自行传到另一设备。宿主限制自动复制时，看板会选中完整副本，按 ⌘/Ctrl+C 即可复制。在对应会话的同一入口粘贴，核对原文和目标卡，点「确认保存到当前卡的空草稿」。副本含草稿文字和来源会话标识。工具或原生会话 ID 不同时，页面会提示重新选卡；已有草稿、待核验的投递和模型选择均会保留。

### 核对旧版看板的手动标记

要将 DSH 旧标记应用到一张本机会话卡，先打开目标卡，在「会话设置」的「核对 DSH 标记文件」中选择 `handoff-board.json`。文件在本标签页读取，成功后显示文件名。取消重选会保留当前预览，选择另一份文件会清除旧选择。核对目标卡的来源与会话 ID，从列表选取标记，再分别确认进度、归档或移入回收站。已有手动进度会保留。「进行中」只能由实际运行决定。旧名称供核对使用。打开未记录数据库的 OpenCode 旧卡时，先用上方「核对旧卡来源」辨认目标卡。

已有 DSH 看板 JSON 和本机看板完整快照时，可在本地预览旧卡与各来源的对应关系。快照使用 `/api/local-sessions/board?view=all` 的 `tasks` 结构，以便核对已归档、回收站和离线卡片。只想核对看板自身旧卡时，第一份 JSON 可以写成 `{}`。

```sh
npm run --silent merge:preview -- <DSH看板.json> <完整看板快照.json>
```

`legacyCards` 列出未记录数据库的 OpenCode 旧卡，保留原任务 ID、手动进度和归档状态。`candidates` 列出快照里原生 ID 相同的卡，可用完整 `sessionId` 区分库，`mounted` 表示该次快照包含对应的原会话。只有一条候选也需要人工核对。DSH 的来源不明标记在 `conflicts` 中保留原值。命令只输出报告；草稿保存在各自卡片中。

Gateway 定向验收（合成会话与临时数据库，不调用真实模型）：

```sh
(cd services/api && PYTHONPATH=../../modules/workflow-center/backend \
  .venv/bin/python -m pytest -q tests/agent_gateway/test_kanban_gateway_stream.py ../../tests/test_opencode_first_use.py)
```
