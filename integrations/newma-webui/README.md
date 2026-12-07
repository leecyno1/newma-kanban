# Newma WebUI 会话桥

此处是既有宿主的接入代码，不是完整 WebUI，也不是通用 Hermes 插件。接入完整宿主时以现有权限、登录和原生聊天区为准。

- 云会话路径：`SessionBoard → SDK sessions.open → Desk ModuleFrame / hostSessions → static/session_board.js → static/desk_collaboration.js → static/sessions.js`。仅传会话 ID 与当前 Profile 范围；宿主重查可见性。复用原生聊天和草稿，不新建会话或自动发消息。只把打开回执传给看板，不传对话正文。
- 同机本地看板：完整 WebUI 需显式设置 `NEWMA_DESK_LOCAL_SESSIONS_ORIGIN` 为看板回环 Origin，例如 `http://127.0.0.1:18989`，并在 `HERMES_WEBUI_CSP_FRAME_EXTRA` 中列入同一精确 Origin。检查宿主的 `api/plugins.py` 和 `api/helpers.py`，只由宿主注入本地 Origin，不采纳第三方模组自行声明的地址。
- `static/local_session_panel.js` 打开现有右侧对话。消息使用 `newma:mod-host:v1`，绑定当前模组、工程、工作区、窗口、Origin 与请求 ID；任务定位只接收 `taskId` 及可选已校验的 `history`。切卡或换 Profile 丢弃迟到结果。打开视图不是授予访问、自动执行或成功定位正文；右侧读取仍使用自己的看板连接。
- 远程或手机浏览器不会自动访问宿主机器的 localhost。此代码未实现远程代理。本地候选已在隔离 Newma WebUI 的真实网页和 HTTP 接口验证，使用受控模组窗口绑定。切换工作区可以立即读新目录。原生聊天区单独读取并显示正文，看板仅收到打开回执。切卡期间保留当前聊天内容；新会话的最近消息读到、所属 Profile 和当前打开请求都核对成功后，才进入原生聊天。Profile 切换期间返回待重读状态。

会话目录与项目目录都须属于当前 Profile。宿主返回跨 Profile 汇总时，看板拒绝读取或开卡，即使响应里的 `active_profile` 与页面一致。旧宿主可省略 `all_profiles` 字段。命名根 Profile 使用宿主自己的默认身份别名判断，开卡时再次核对原目录范围。

宿主配对涉及 `static/session_board.js` 的请求处理、`static/desk_collaboration.js` 的 `openBoardSession` 和 `static/sessions.js` 的导航及历史读取。按上述函数合并，保留完整宿主已有的确认对话框和其他页面逻辑。

根目录运行 `npm run test:webui`。
