# 原生终端画面服务

Desk Gateway 的可选常驻终端内核。使用固定版 xterm 6.0，与网页终端同代；只维护终端状态和能力应答，不运行模型、shell 或工程脚本，不持有模型凭据。

安装与测试：

```sh
npm ci --prefix services/terminal-screen --ignore-scripts
node --test services/terminal-screen/render.test.mjs
services/api/.venv/bin/python -m pytest services/api/tests/agent_gateway/test_terminal_screen.py -q
```

看板启动脚本同时显式传 `--enable-terminal --enable-terminal-screen` 才使用；默认启动参数、已运行服务不变。原生 Agent 每个 PTY 对应一个无网络、无HTTP监听的Node渲染进程；普通工程shell维持原通道。未安装时拒绝启动该原生会话，不偷偷回退。

网页全关后，服务端仍解析输出并回答光标位置、设备属性、模式、字符窗口尺寸、前景/背景色等已支持的查询。浏览器对应查询交给服务端处理，键盘、鼠标和粘贴仍走原输入授权，不重复应答。

重开或原始缓存有缺口时，从序列化屏幕恢复正常/备用缓冲区、颜色、光标、模式及最多3000行回滚，而非从截断的ANSI片段猜画面；随后仅发送增量。序列化期间新输出继续递送。高输出时PTY读取受渲染管道背压约束，不无限积压。

CLI结束后保存最后画面并回收Node；显式停止及Gateway退出均回收自有进程。渲染进程异常时保留CLI、暂停输入并提示，不自动接管或重启。Gateway服务重启仍会结束CLI，暂不支持跨服务重启恢复。xterm不支持的扩展协议（例如部分kitty图像/键盘协议）不因此变为可用；真实供应商TUI和网页性能仍须单独验收。
