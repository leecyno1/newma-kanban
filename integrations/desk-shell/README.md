# 完整 Desk 的看板接入位置

这里提供接入参考，不能独立构建 Shell。完整 Desk 仍维护共用菜单、主题、权限和 Gateway。在完整宿主源码中核对以下位置后，再组合迁移包里的看板：

- `apps/shell/src/components/Sidebar.tsx`：只在看板是该项目唯一模组时隐藏二级栏，保留其他项目原导航。相关回归在同目录的 `Sidebar.test.tsx`。
- `apps/shell/src/components/ModuleFrame.tsx`：仅对 `workflow-sessions` 的 `sessions.snapshot`、`sessions.open` 复用宿主连接。由本目录的 `hostSessions.ts` 展示桥接，依赖完整 Shell 中的 `hostBridge`，不要直接搬到业务层。
- `mods/workflow-sessions/mod.json`：稳定 Mod 身份和调用权限。前端外层嵌入页和本机看板内层是两个入口，详见根 README。
