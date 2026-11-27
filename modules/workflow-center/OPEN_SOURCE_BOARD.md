# 会话看板开源选型与 Desk 适配

## 2026-10-26 工程文件引用

按search-first检查既有AttachmentStore、HAPI的cli/src/modules/ripgrep/index.ts文件检索，以及Kandev工作区文件检索的边界。吸收rg只枚举路径/按结果限量、输入合并、旧响应取消与先选文件再附加的方式；没有复制完整编辑器、引入新框架/依赖或另造执行器。复用原任务附件存储，使Codex/Claude共享同一快照输入。

本轮只落地按钮式“＠ 工程文件”搜索/预览/不可变快照，保持五列与原对话；不宣称输入@补全、语言服务或文件编辑器已完成。独立和Desk业务10文件限定对齐，18967本地已加载；实际接口与隔离HTTP+React通过，零模型调用，视觉/帧率未验，未正式发布。下一步仍需OpenCode原生、newma本地右侧联动与原IDE共享控制。

## 2026-10-26 Claude原生协议接入

按search-first复用已克隆HAPI的cli/src/claude/sdk/query.ts审批/interrupt协议，以及本机官方@anthropic-ai/claude-agent-sdk0.3.165的sdk.d.ts；核对已安装Claude Code2.1.310，不安装另一套SDK或搬入其运行内核。只新增共享Gateway薄适配，业务继续消费既有Run事件和任务卡片。

双向stream-json的initialize、user、can_use_tool、control_response、interrupt已经真实验证；不输出thinking，不提供updatedPermissions永久授权。restricted/safe-mode不保留用户provider env，已用严格白名单单独传递模型连接项，禁止继承hooks/工具allow。Claude工具权限不是OS沙箱；下一轮模型参数贯通，但没有把下一轮选择叫运行中热换。保留原五列/同一对话表面，非T3整套工作台移植。

真实连续问答、附件、允许/拒绝/中断以及完整HTTP+React卡片链路通过；18967本地已加载，未正式发布。OpenCode未安装，原IDE共享控制和真实浏览器体验仍待做；以下为历史阶段。

## 2026-10-26 附件输入实现

本轮复用现有看板/原生Codex链路，按安装版0.147.0 Schema的localImage及text输入接入附件，不引入新的聊天框架或执行内核，不宣称新开源项目已集成。图片、文本/代码、文字PDF与仅附件steer经真实隔离模型验收，模型/权限不变。业务源码9文件限定对齐Desk，18967本地已加载；证据在Desk runtime/kanban-attachments-acceptance-FarsvN。PDF可选pypdf，独立环境缺失会明确提示；视觉/帧率未验，未正式发布。工程文件浏览/@引用、其他CLI原生、newma右侧映射等仍待做。

## 2026-10-26 更新：运行中追加

按安装版Codex 0.147.0 Schema核对turn/steer的expectedTurnId、text input与turnId回执；官方OpenAI页面仍403。未引入新框架，延续原生线程所有权、持久请求回执和按需展开历史的现有设计。两轮隔离真实Codex HTTP+React验证同turn收到追加并采纳最终答复；默认权限/审批不变。

新增的是看板持有的新任务线程的steer，不是接管任意IDE。模型只在下一轮切换；附件、Claude/OpenCode和浏览器视觉/流畅度仍待验。下文steer待做是更早的历史记录。

## 2026-10-26 更新：工程编辑、确认与diff

继续使用已安装CLI Schema核对workspaceWrite、on-request、user reviewer、commandExecution/fileChange requestApproval、serverRequest/resolved、fileChange及turn/diff/updated；官方OpenAI页面本轮仍403。延续CodexMonitor/HAPI的逐请求路由与只回应当前持有线程，不新搬运行内核。共享Gateway新增显式工程写入和本次accept/decline；实际隔离CLI与HTTP+React链路已验，未自动审批。

终端执行apply_patch时可能没有原生fileChange事件，本轮真实测试复现后增加单一命令补丁识别；只解析，不执行或整仓扫描。不是任意shell写入审计。前端按需展开差异/旧Run，保持轻量矩阵；仍未完成附件、steer、Claude/OpenCode原生能力及浏览器视觉验收。以下“只读/审批待做”是更早阶段。

## 2026-10-26 更新：原生Codex协议落地

- OpenAI Docs所指官方app-server文档返回403，未把网页摘要当正文证据。使用本机codex-cli 0.147.0的`app-server generate-json-schema`产物核对initialize、thread/start/resume、turn/start/interrupt、model/list和通知字段；产物保留在Desk `runtime/kanban-native-acceptance-U26TCl/protocol`。
- 已克隆CodexMonitor的`src-tauri/src/shared/codex_core.rs` / `backend/app_server.rs`、Kandev的codexappserver适配、HAPI的runtime/registry/permissions用于核验协议、所有权与未知提交不重发。没有整套搬入其运行内核；实现只放Desk共享Gateway，业务只消费受控事件。
- 现已落地每卡/目录持久线程、真正可见文字delta、工具过程、持续对话、low/只读、下一轮模型、owned turn interrupt及持久游标回放。正式默认不变，候选开关显式启用。尚未开放编辑/审批/附件diff/运行中追加或其他CLI原生控制。
- 真实专用Codex及18967完整链路通过；可见UI只做HTTP/React验证，浏览器被Work设置禁用。以下为历史选型/阶段记录，不代表本轮仍只有原记录扫描。

## 2026-10-26 更新：吸收消息/滚动/快捷键局部模式

继续核验已克隆并固定提交的源码，没有重新克隆或把上游静态页当真实CLI验收：

- Desk既有 `apps/shell/src/components/CopilotMarkdown.tsx`：同系列react-markdown 9、remark-gfm 4，禁止原始HTML和自动远程图片。业务仓新增薄渲染层，未导入Shell内部组件。
- CodexMonitor `src/features/messages/components/useMessagesViewState.ts`：距底阈值与跟随ref，向上读不抢位置；`src/features/composer/hooks/useComposerShortcuts.ts`：焦点作用域、IME/重复事件处理。实现为本项目的轻量状态，不复制其Tauri后端。
- Kandev `apps/web/components/shared/memoized-markdown.tsx`：按正文隔离消息渲染。本项目用标准React.memo和动态import，不搬入其复杂缓存或工作区。
- HAPI每会话窗口/订阅思路用于本项目的原生记录SSE；当前仍是有界最近60条、1秒读取间隔，不是其完整游标分页/重放，也不是原生逐字delta。

下一层原生协议入口已核验：CodexMonitor `src-tauri/src/shared/codex_core.rs` 的turn/start、steer、interrupt及前端useAppServerEvents；CloudCLI的Claude Agent SDK；OpenChamber的OpenCode事件/permission接口。它们只是后续共享Gateway适配依据，当前没有实现原生工具/审批/中断控制，不能据此宣称全部IDE功能已接通。

## 2026-10-25 更新：用户确认全宽五列，进入正式实现

8个官方候选均已隔离克隆并固定提交，前端构建及HTTP可用性检查通过；HAPI空Hub真实启动通过。PLANKA后端装配未完成，其他后端有各自隔离/工具链限制。浏览器接口失败，不能排名真实UI流畅度。

本轮选择局部吸收、不移植整套IDE：

- Kandev：Task与NativeSession分离、Quick Chat弹窗/视图分层。新版TaskBoard与TaskConversation独立，任务状态持久保存，原生对话按需读取。
- PLANKA：归档/回收站与任务进度分开，记录恢复目标。新版tasks.py实现同类恢复语义；不调用PLANKA硬删，也不复制Kandev归档停会话/清worktree的逻辑。
- HAPI：消息窗口缓存、增量事件与游标恢复是下一轮主参考。本轮只有会话缓存和轮询，尚未移植SSE或实现流式。
- CCAM旧定向移植保留在view=legacy，不继续作为新任务库的主界面。Vibe Kanban已停止维护，不作为新底座；T3仅作局部参考。

本轮新代码为基于本项目协议的实现，没有复制上述候选的运行内核或修改许可证。原有CCAM来源声明保留。下面2026-10-24内容是历史决策；新判断以本节为准。


调研时间：2026-10-24。来源为 GitHub 仓库 README、许可证和实际源码，不以星数替代兼容性判断。

## 结论

采用 **Claude Code Agent Monitor（CCAM）的 MIT 看板组件定向移植**，不引入第二套 Agent 运行后端。仍归 workflow-center / workflow-sessions，15 个大工程的边界不变。

| 项目 | 优点 | 本轮选择 |
| --- | --- | --- |
| [Claude Code Agent Monitor](https://github.com/hoangsonww/Claude-Code-Agent-Monitor) | MIT；已有会话发现、状态分栏、每栏展开、实时事件观察 | 采纳看板分栏/记录合并代码；后端/hooks不移植 |
| [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) | Apache-2.0；任务、工作区、代码审查成熟 | README 已宣布 sunsetting，不作为新的长期底座 |
| [CloudCLI](https://github.com/siteboon/claudecodeui) | 既有会话发现、续聊、网页终端、项目管理 | AGPL-3.0；完整工作台较重，不将其代码混入 Desk |
| [HAPI](https://github.com/tiann/hapi) | 多终端接力、远程审批、原生 CLI 包装 | AGPL-3.0；Codex shared sessions 文档要求 >=0.154.0，本轮不升级工具/改运行方式 |
| [Kandev](https://github.com/kdlbs/kandev) | 支持 Qoder/Hermes 等多种 Agent，Kanban+工作区编排 | AGPL-3.0；多工具支持不等于接管任意既有会话，暂不整套引入 |

没有发现无需配置便能安全控制本机所有既有 CLI 会话的统一成品。不能把“能启动某 Agent”当成“能向当前已运行会话投递消息”。

## 实际复用范围

- 固定 CCAM 提交：`3cb22ae4a4e2ca31145351e1d73e05d0ff41f2dc`。
- `client/src/pages/KanbanBoard.tsx` → `src/vendor/ccam/KanbanBoard.tsx`：保留分栏、独立展开、空态、计数；抽取为数据/卡片可注入的组件。
- `client/src/lib/merge-by-id.ts` → `src/vendor/ccam/merge-by-id.ts`：相同身份取最新时间，保留首次出现顺序、相同时刻保留先到项；接入 Desk 时间字段。
- MIT 原文在 `src/vendor/ccam/LICENSE.txt`；随前端构建打包，底部“开源组件与许可”可查看。修改边界见同目录 README。

这不是完整 CCAM 安装，也不是给原页面改个名字。没有执行上游 setup/install-hooks，没有新建 CLI 进程、终端、数据仓库或遥测上传。

## Desk 增强

1. 保持五栏矩阵与语义色，无阴影，卡片最小高度72px；原生状态与人工完成确认仍分开。
2. 每栏先渲染30张；栏头总数、栏底已显示数始终可见，可继续展开或一键全部。搜索匹配全部已读取数据，不局限当前渲染页。
3. 按真实项目路径筛选，避免同名文件夹误合并；工具/关键词/项目/状态可叠加，支持清除筛选。
4. 星标关注并在各栏置顶，可只看关注；保存仅在当前浏览器，不写原工具置顶或会话记录。
5. 最近更新、最久未更新、标题排序；时间缺失放最后。重复会话取最新条目，不在多个栏重复显示。
6. “需要处理”包含人工审核标记及未确认投递，不仅检查原生 attention 字段。
7. 原会话详情、回复确认、回执、原应用跳转沿用已有实现。无额外 npm 依赖；云端只读看板未替换。

## 验收与边界

- 独立源码和Desk快照各17项前端测试通过，类型检查通过；独立根路径/Desk路径/专用会话构建及Desk工作区构建通过。
- 新增测试覆盖重复身份最新记录、跨工具身份隔离、关注优先/覆盖、真实项目路径、缺失时间、首屏30张/总数/空态。
- 浏览器工具策略拒绝获取18964页面，已停止浏览器动作，没有用其他浏览器或网络方式绕过。新页面的截图、真实点击、窄屏/深色仍待验；不沿用上一轮截图当本轮证据。
- 发现旧18964服务已停止，使用原命令、原回执库重新启动独立看板（PID64188，127.0.0.1），服务启动完成。未重启Desk整栈，不发送消息，不修改原CLI记录。
- 各工具实际互动能力维持 LOCAL_SESSIONS.md 的既有边界：本轮没有解决当前Codex桌面socket缺失、Claude/Hermes运行中投递，以及OpenCode/OpenClaw本机缺会话的问题。
- 已限定同步业务前端和许可证到Desk；无提交、推送、固定版本更新或云端发布。

下一步应先手动验收刷新→连接→项目筛选→关注→展开→打开详情；后续若引入原生事件/hooks，须单独审核其配置变更与会话生命周期，不能因上游有功能就标记Desk已支持。
