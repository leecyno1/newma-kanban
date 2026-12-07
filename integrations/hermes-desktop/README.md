# Hermes Desktop 会话看板

从底部状态栏打开「会话看板」，可以搜索当前连接的历史会话并回到原聊天。插件在打开面板后读取目录，保留原生顺序，最多显示 500 条。宿主历史目录缺少可靠的实时状态，卡片列在「状态未知」。关掉面板或切换连接会撤下旧目录。

## 在自己的测试实例中加载

在看板仓库根目录安装模块依赖并构建。

```sh
npm --prefix modules/workflow-center ci
npm --prefix modules/workflow-center run hermes-desktop:build
```

把 `modules/workflow-center/dist-hermes-desktop/plugin.js` 放入该实例的 `$HERMES_HOME/desktop-plugins/newma-session-board/`。打开 **技能与工具 → 插件**（英文界面的 **Capabilities → Plugins**），点 **重新扫描**，搜索 **Newma** 并启用 **Newma 会话看板**。搜索标题或会话 ID，点击卡片会再核对一次当前目录，并让 Hermes 打开原聊天。停用插件会移除状态栏入口并关闭插件面板。

## 已验证的桌面版本

- macOS Apple Silicon 公开 Canary `0.23.5+canary.20261130T232922Z`（`fe7c80173c4a92a9add889b6737fd11cc9028a72`）已通过签名及公证检查。用官方 Canary 通道的完整应用包在隔离实例实测手动启用、打开五列、搜索、打开原会话正文和停用。
- 官网 DMG 的 Apple Silicon 引导器 `0.0.1` 已在隔离 macOS 15.6.1 来宾中完成首装并启动其本地构建的桌面应用。实际 Hermes Agent 为稳定版 `v0.23.5`（`a428f5344f777ccafe389c79d5b09384abef1437`），桌面状态栏显示 `v0.23.5`，应用包的 Info.plist 版本为 `0.0.0`。跳过模型配置后，通过桌面的插件重新扫描、手动启用、打开五列、搜索、打开原会话正文和停用均已实测。在本次隔离来宾中，安装依赖需要显式代理，并预先缓存了与上游锁文件哈希相符的 FFmpeg。
- 2026 年 12 月 1 日核对的 macOS 公开稳定通道 `0.22.0`（`e06df9c2eae6901f4c88f464e0ae6e753c0428b8`）缺少插件 SDK 的连接代次接口与本地会话目录的 `scope: "stored"` 响应。当前看板在已知不兼容的 SDK 上显示升级提示，并跳过会话读取。

已在 NousResearch/hermes-agent 提交 `8fc0374447313e276f6b9a2764bfc750190c966a` 的浏览器版 Desktop 和 macOS 原生 Electron 44.10.2 窗口验收，两者均连接真实 Gateway。本地历史目录使用带有 `scope: "stored"` 的分页 `session.list`。仅加载此桌面插件即可，无需安装 Python 插件或配置模型密钥。没有保存模型的历史会话能否恢复，仍取决于原宿主及其模型设置。已经在原生窗口打开的会话可能离开历史目录，仍可通过宿主的聊天标签返回。

## SSH 来源

SSH 看板标题旁显示来源名称和档案。目录与开卡都绑定到已登记的 SSH 来源，隐藏和归档的会话不会显示。即使两台主机都有同名档案、同 ID 聊天，点卡也会要求宿主重新读取所选来源的正文。

面板可见时，每 15 秒用一条记录核对 SSH 来源是否仍可读取。宿主报告断线，或来源读取失败时，会撤下卡片并取消等待中的开卡。宿主重新建立连接后会重新读目录。如果看到「请重新连接后刷新」，先在 Hermes 的连接设置重新应用已保存的 SSH 来源，再按需点看板的「刷新」。

在仓库根目录运行 `npm run test:hermes` 可临时构建并验证两个 Hermes 入口。源码构建和上述公开 Canary 均在两台独立 Ubuntu 虚拟机上实测了同 ID 开卡、来源切换、断线撤卡和迟到回执。Canary 的宿主重新建立隧道后，看板可恢复目录并打开原会话。
