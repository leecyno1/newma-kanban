# CCAM → Desk 定向移植

- 上游：https://github.com/hoangsonww/Claude-Code-Agent-Monitor
- 固定提交：`3cb22ae4a4e2ca31145351e1d73e05d0ff41f2dc`
- 许可证：MIT，原文见 LICENSE.txt；构建后可在看板底部查看。
- 原文件：`client/src/pages/KanbanBoard.tsx`、`client/src/lib/merge-by-id.ts`。

移植的是分栏、每栏独立展开、空态/计数和最新记录合并；不是上游完整应用。
改动：通用类型和renderCard注入，保留Desk五状态语义，主题/中文/紧凑布局；每页10→30，一键全部、可聚焦滚动区域与显示进度；时间字段用访问器连接Desk DTO。
没有复制上游Express服务、SQLite库、Agent Runner、hooks安装器、终端、设置编辑器或远程连接。原六类CLI读取/回复适配仍归Desk维护。

后续升级：比较以上两个上游文件，人工合并；不能覆盖Desk样式/状态判断或自动运行上游setup。单测覆盖去重与分类；界面需验证展开、项目过滤、关注及详情。
