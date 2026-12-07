# Hermes WebUI 会话看板

在 Hermes 聊天侧栏点「会话看板」，即可按当前 Profile 读取云端会话。五列、会话搜索、项目筛选和置顶筛选复用看板核心。点卡片后再核对一次目录，由 Hermes 打开原聊天和编辑区。此入口只请求会话与项目元数据，对话正文由宿主加载。

## 构建与加载

在看板仓库根目录执行：

```sh
npm --prefix modules/workflow-center ci
npm --prefix modules/workflow-center run hermes:build
```

产物在 `modules/workflow-center/dist-hermes/`。Hermes 管理员可将其作为受信任的同源扩展加载。全新的独立实例可在启动 Hermes 的同一终端设置：

```sh
export HERMES_WEBUI_EXTENSION_DIR="/看板仓库的绝对路径/modules/workflow-center/dist-hermes"
export HERMES_WEBUI_EXTENSION_SCRIPT_URLS="/extensions/board.js"
export HERMES_WEBUI_EXTENSION_STYLESHEET_URLS="/extensions/board.css"
```

沿用宿主自己的启动方式，重载对应实例页面。若已有扩展目录，将这两个文件放在其中独立子目录，再把相应脚本和样式路径追加到原有扩展清单。移除这两条入口并重载即可卸载。

## 配对版本与测试

已在 `nesquena/hermes-webui@af38fa4a872024f433b730a3f5badbb2e8ee8ac2` 验证。入口依赖该版本的原生会话打开函数与 Profile 切换状态。会话和项目接口均须明确返回当前范围及 `all_profiles: false`。切换 Profile、离开当前标签或关闭看板会撤下列表，在途目录结果随该次打开失效。升级宿主时须复验这组约定。

根目录 `npm run test:hermes` 会临时构建发行脚本并运行菜单、同 ID 跨 Profile、拒绝汇总目录的回归。实机复验用两条属于不同 Profile 的合成会话，依次从侧栏点开看板和原聊天，再在开卡读取途中切换 Profile。
