# newma 看板 · 接手须知

- 先读 本地交接文件（如存在） 和 [README.md](README.md)。打开本目录或 `kanban.code-workspace`；不要依赖原机器挂载点或旧聊天。
- 看板唯一业务源码在 `modules/workflow-center`：前端在 `src`，本机后端在 `backend/newma_workflow/workflow_runtime/local_sessions`。DSH 宿主适配只改 `hosts/dsh`。`services/api` 是 Desk 公共 Gateway 切片；共享改动应回流到 Desk，不分叉或重造执行内核。
- 保留 DSH 风格、来源色标、项目／进度视图、五列和统一筛选；Desk 不再增加二级菜单。只吸收 Newma 的对话、CLI 和工程工具。「确认完成」不归档，历史会话状态不明不等于待审批。
- 默认只读预览；开卡不启动 CLI。发送、接棒、回填、危险编辑均走现有权限和明确确认。回填创建新原生会话，不覆盖原会话日志；未知结果不自动重试。保留 `workflow-sessions`、`@handoff/session-sync`、`handoff` 等兼容身份。
- 禁止携带、导出或提交账号凭据、真实聊天数据库、用户配置、历史 profile、浏览器登录态和运行缓存。已有用户数据保留；不自动迁移数据库、安装到日用 profile、重启宿主或发布。
- 浏览器只复用已有 Chrome 或 Codex 内嵌；不另起 Profile/无痕窗口，不抢焦点，不导出 Cookie。需要登录或两条入口均不可用时只说明一次。
- 改核心代码、保留其他人的改动，用小而直接的回归。测试先用合成数据或临时状态；交接注明实际命令、结果、是否已加载、真实 CLI／宿主未验收项。
