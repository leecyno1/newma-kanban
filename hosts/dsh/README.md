# newma看板 · DSH 插件

在 DeepSeek Harness 的侧边栏打开 **newma看板**，按项目或进度查看会话与任务，并从看板返回原会话。插件保留旧身份 `@handoff/session-sync`。自动及定时交棒默认关闭。

![DSH NEXT 侧边栏中的 newma看板](docs/dsh-newma-sidebar.png)

## 安装与启动

验证宿主为 DSH Web `0.2.2-rc.5` 和 DSH NEXT `2.0.24-next`（内置 `0.2.2-rc.5`）。先在 DSH 的插件管理页安装本仓库的固定发行版本。Web CLI 也可以安装：

```sh
dsh plugin --profile web add 'git+https://github.com/leecyno1/newma-kanban-dsh.git#v0.3.0'
```

五列新看板需要单独运行 [Newma Kanban 本机服务](https://github.com/leecyno1/newma-kanban#安装构建与测试)。在插件设置填写 `http://127.0.0.1:18989/mod-runtime/workflow-center/`。首次使用时启动该服务，再从 DSH 侧边栏打开看板。

## 数据和开放能力

本机服务默认只读原会话，打开卡片不会启动 CLI。接棒、交棒及回填会访问受支持工具的本机历史，按现有界面权限和显式确认执行。当前接棒只支持默认数据目录中的 Codex 和 OpenCode 会话。宿主重新连接时插件清除旧投影；新基线无法核验时界面提示重载。

[完整看板源码与 Newma 版本](https://github.com/leecyno1/newma-kanban)
