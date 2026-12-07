# 从 Codex 或 Claude Code 状态栏查看原会话

先启动 [本机会话看板](../../README.md)。下面以独立看板端口 18989 为例。把脚本和 Python 路径换成当前机器上的绝对路径。首次打开链接后，点击「连接本机」读取原会话。页面只有只读历史。

在 macOS 的 VS Code 集成终端中，默认按住 Command 点击「Newma 看板」。如果终端无法读取仓库中的脚本，可将 `statusline.py` 复制到该终端可读的目录，并更新配置中的绝对路径。

## Codex CLI

已验证 Codex CLI 0.172.0 的自定义状态栏。启动 CLI 前在同一个终端明确设置 `CODEX_HOME`，看板服务也需使用相同的原生会话目录。默认值可用 `export CODEX_HOME="$HOME/.codex"`。有自定义目录时继续使用自己的目录。

将以下字段合并到当前 Codex 配置对应的节中。Codex 状态栏同时只能选一个提供方，已有提供方可通过 `/statusline` 切回。配置后重新启动 CLI。

```toml
[features]
tui_extensions_statusline = true

[mcp_servers.newma]
command = "/absolute/path/to/python3"
args = ["/absolute/path/to/newma-kanban/integrations/cli-statusline/statusline.py", "codex", "http://127.0.0.1:18989"]
env_vars = ["CODEX_HOME"]

[tui.status_line_provider]
server = "newma"
tool = "statusline"
```

## Claude Code

已验证 Claude Code 2.1.325。将以下字段合并到本机 Claude Code 设置，用支持 OSC 8 的终端打开状态栏链接。若原来已有 `statusLine`，请先保存原设置以便恢复。

```json
{
  "statusLine": {
    "type": "command",
    "command": "'/absolute/path/to/python3' '/absolute/path/to/newma-kanban/integrations/cli-statusline/statusline.py' claude http://127.0.0.1:18989"
  }
}
```

链接只带工具名、会话 ID 和目录指纹。看板用当前本机服务的目录重新核对。新会话有可能还没有保存历史，此时等原 CLI 保存后重新加载。Claude 的同 ID 文件在该目录下有多份，或宿主与看板的目录不一致时，页面会提示无法核对。

自定义目录用户需在启动 Claude Code 和启动看板服务的环境里设置同一个绝对路径，例如 `export CLAUDE_CONFIG_DIR="$HOME/claude-work"`。状态栏只读页在该目录的 `projects` 下核对会话。未设置时使用 `~/.claude/projects`。这一配置仅用于状态栏的只读历史入口。
