import argparse
from pathlib import Path

import uvicorn

from .server import create_app
from .replies import Replies
from .catalog import Catalog
from .codex_live import CodexLive
from .tasks import TaskStore


def main():
    parser = argparse.ArgumentParser(description="Desk 本机会话看板（不经公网代理）")
    parser.add_argument("--port", type=int, default=18964)
    parser.add_argument("--frontend-dist", type=Path, required=True)
    parser.add_argument("--enable-replies", action="store_true")
    parser.add_argument("--tasks-path", type=Path,
                        default=Path.home() / ".local/state/newma-workflow/kanban-tasks.sqlite3",
                        help="看板任务库；不修改原生CLI记录")
    parser.add_argument("--codex-socket", type=Path, help="显式连接现有 Codex app-server Unix socket；不自动启动/恢复会话")
    parser.add_argument("--receipts-path", type=Path,
                        default=Path.home() / ".local/state/newma-workflow/local-session-receipts.sqlite3",
                        help="本地投递回执库，不保存聊天正文；同一时刻只允许一个看板服务使用")
    args = parser.parse_args()
    catalog = Catalog()
    live = CodexLive(args.codex_socket.expanduser().resolve(), catalog.codex_root) if args.codex_socket else None
    catalog.codex_live = live
    replies = Replies(store_path=args.receipts_path.expanduser().resolve(), codex_live=live)
    uvicorn.run(create_app(args.frontend_dist.resolve(), enable_replies=args.enable_replies, replies=replies,
                          catalog=catalog, task_store=TaskStore(args.tasks_path.expanduser().resolve())),
                host="127.0.0.1", port=args.port, access_log=False)


if __name__ == "__main__":
    main()
