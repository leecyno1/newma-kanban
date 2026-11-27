# 看板业务核心

以迁移包根目录的 [AGENTS.md](../../AGENTS.md) 和 本地交接文件（如存在） 为准。看板入口在 `src/SessionBoard.tsx`、`src/TaskBoard.tsx`，本机状态和会话在 `backend/newma_workflow/workflow_runtime/local_sessions`。独立工作流的共用目录保持现状；不要为看板清理而拆断依赖。保留锁定的 vendor 包，构建和验收命令见根 README。
