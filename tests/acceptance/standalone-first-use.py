"""Exercise the built standalone board with fresh state and synthetic history."""

import argparse
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing, contextmanager
from html.parser import HTMLParser
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urljoin
from urllib.request import ProxyHandler, Request, build_opener


ROOT = Path(__file__).resolve().parents[2]
BOARD = "/mod-runtime/workflow-center/?workspace=sessions&source=local"
LOCK_DIAGNOSTIC = "本地回执库已由另一看板服务使用"
SESSION = "b054dd59-b066-4add-8fe6-2af222945ab2"
PAIRED_DRAFT = "Newma 双机接续验收 🧪\n第二行：只保存草稿"
HTTP = build_opener(ProxyHandler({}))


def port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def receipts_path(state, launcher):
    if launcher:
        return state / "home" / ".local/state/newma-workflow/local-session-receipts.sqlite3"
    return state / "receipts.sqlite3"


@contextmanager
def service(frontend, state, port_number, label, launcher):
    env = {**os.environ, "HOME": str(state / "home"), "USERPROFILE": str(state / "home"),
           "CODEX_HOME": str(state / "codex"), "CLAUDE_CONFIG_DIR": str(state / "home" / ".claude"),
           "XDG_DATA_HOME": str(state / "data"), "PYTHONUTF8": "1"}
    log_path = state / f"{label}.log"
    argv = [sys.executable, "-m", "newma_workflow.workflow_runtime.local_sessions",
            "--frontend-dist", str(frontend), "--port", str(port_number),
            "--tasks-path", str(state / "tasks.sqlite3"), "--receipts-path", str(receipts_path(state, launcher))]
    if launcher:
        argv = [str(launcher), str(port_number)]
        env.update(PATH="/usr/bin:/bin", PYTHONHOME=str(state / "unavailable"), PYTHONPATH=str(state / "unavailable"))
    with log_path.open("wb") as log:
        process = subprocess.Popen(argv, cwd=state if launcher else ROOT, env=env, stdout=log, stderr=subprocess.STDOUT)
        try:
            yield process, log_path
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=8)


def read(url, token=None):
    headers = {"X-Local-Session-Token": token} if token else {}
    with HTTP.open(Request(url, headers=headers), timeout=2) as response:
        return response.read()


def connect(process, log, origin):
    endpoint = origin + "/api/local-session-connection"
    deadline = time.monotonic() + 25
    while process.poll() is None and time.monotonic() < deadline:
        try:
            if "Uvicorn running on " + origin in log.read_text(encoding="utf-8", errors="replace"):
                return json.loads(read(endpoint))
        except (URLError, TimeoutError):
            pass
        time.sleep(0.1)
    raise RuntimeError("Standalone server did not start:\n" + log.read_text(encoding="utf-8", errors="replace"))


class Assets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.scripts = []
        self.styles = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "script" and attrs.get("type") == "module" and attrs.get("src"):
            self.scripts.append(attrs["src"])
        if tag == "link" and attrs.get("rel") == "stylesheet" and attrs.get("href"):
            self.styles.append(attrs["href"])


def check_assets(origin):
    assets = Assets()
    assets.feed(read(origin + "/").decode())
    assert assets.scripts and assets.styles, "The first page did not reference built scripts and styles"
    for path in assets.scripts + assets.styles:
        assert path.startswith("/mod-runtime/workflow-center/"), path
        assert read(urljoin(origin, path)), path


def seed(state, history):
    transcript = state / "home" / ".claude" / "projects" / "fixture" / f"{SESSION}.jsonl"
    transcript.parent.mkdir(parents=True)
    rows = [{"type": role, "sessionId": SESSION, "cwd": str(state), "message": {"role": role, "content": text}}
            for role, text in zip(("user", "assistant"), history, strict=True)]
    original = "".join(json.dumps(row) + "\n" for row in rows).encode()
    transcript.write_bytes(original)
    return transcript, original


def check_untouched(state, transcript, original, launcher):
    assert transcript.read_bytes() == original, "The synthetic native history changed"
    with closing(sqlite3.connect(receipts_path(state, launcher).as_uri() + "?mode=ro", uri=True)) as receipts:
        assert receipts.execute("SELECT COUNT(*) FROM receipts").fetchone() == (0,), "Found a delivery receipt"


def check_paired_draft(role):
    print(f"本次仅使用这段合成草稿（两行）\n{PAIRED_DRAFT}", flush=True)
    if role == "source":
        print("在「补充需求」输入两行草稿，打开「会话设置 → 跨设备接续草稿」。\n"
              "点击「复制草稿副本」，如页面提示已选中，再用系统复制快捷键。将完整副本交给另一台设备的接收端。\n"
              "接收端确认保存并重载后，核对源端草稿与原始问答仍在。", flush=True)
    else:
        print("先核对「补充需求」为空，再打开「会话设置 → 跨设备接续草稿」并粘贴完整副本。\n"
              "核对预览显示正确目标和两行草稿，确认前「补充需求」仍为空。\n"
              "点「确认保存到当前卡的空草稿」。在同一标签页重载整页，点「连接本机」并重开卡片，核对草稿逐字恢复且正文仍是接收端的一问一答。", flush=True)
    if input("完成所有上述页面检查后输入 PASS，否则按 Enter 结束验收。").strip() != "PASS":
        raise SystemExit("页面草稿验收未确认。")


def run(frontend, browser, paired_draft, launcher):
    with tempfile.TemporaryDirectory(prefix="Newma 首装 ") as directory:
        state = Path(directory).resolve()
        initial_port = port()
        origin = f"http://127.0.0.1:{initial_port}"
        with service(frontend, state, initial_port, "first", launcher) as (owner, log):
            connection = connect(owner, log, origin)
            token = connection["token"]
            assert not connection["repliesEnabled"]
            check_assets(origin)
            board_url = origin + "/api/local-sessions/board"
            try:
                read(board_url)
            except HTTPError as error:
                assert error.code == 401
            else:
                raise AssertionError("The board was readable without the local connection token")
            assert json.loads(read(board_url, token))["tasks"] == []
            if browser:
                print(f"在现有浏览器打开 {origin + BOARD}", flush=True)
                input("点击「连接本机」，确认五个空进度列后，按 Enter 写入一条合成历史。")

            history = ["Newma synthetic question", "Newma synthetic answer"]
            if paired_draft:
                history = [f"{line} ({paired_draft})" for line in history]
            transcript, original = seed(state, history)
            board = json.loads(read(board_url, token))
            assert len(board["tasks"]) == 1, board["tasks"]
            row = board["tasks"][0]["session"]
            assert row["nativeId"] == SESSION and row["tool"] == "claude"
            if os.name == "nt":
                assert board["processError"] and not row["replySupported"]
            messages_url = f"{origin}/api/local-sessions/{quote(row['id'], safe='')}/messages"
            messages = json.loads(read(messages_url, token))["messages"]
            assert [message["text"] for message in messages] == history

            with service(frontend, state, port(), "contender", launcher) as (contender, contender_log):
                assert contender.wait(timeout=20) != 0
                assert LOCK_DIAGNOSTIC in contender_log.read_text(encoding="utf-8", errors="replace")
            if browser:
                print("刷新看板，打开合成会话并核对一问一答：", *history, sep="\n", flush=True)
                if paired_draft:
                    check_paired_draft(paired_draft)
                else:
                    input("核对后按 Enter 检查重启。")
            task = {"id": "newma-first-use", "title": "首次安装验收任务"}
            request = Request(origin + "/api/local-sessions/tasks", json.dumps(task).encode(),
                              {"Content-Type": "application/json", "X-Local-Session-Token": token})
            with HTTP.open(request, timeout=2) as response:
                assert response.status == 201
                assert json.load(response)["title"] == task["title"]
            check_untouched(state, transcript, original, launcher)

        with service(frontend, state, initial_port, "restarted", launcher) as (restarted, log):
            token = connect(restarted, log, origin)["token"]
            tasks = json.loads(read(board_url, token))["tasks"]
            assert len(tasks) == 2 and any(row["id"] == task["id"] and row["title"] == task["title"] for row in tasks)
            check_untouched(state, transcript, original, launcher)
    result = ("standalone assets, task persistence after restart, unchanged native history, "
              "zero delivery receipts, and receipt lock across processes")
    if launcher:
        result += "; extracted launcher with a system-only PATH"
    if paired_draft:
        result += f"; operator confirmed the {paired_draft} draft steps"
    print(f"PASS ({sys.platform}): {result}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--frontend-dist", type=Path, default=ROOT / "modules/workflow-center/dist-sessions")
    parser.add_argument("--portable-launcher", type=Path, help="Exercise the launcher from an extracted portable bundle")
    parser.add_argument("--browser", action="store_true", help="Pause for checks in an existing browser")
    parser.add_argument("--paired-draft", choices=("source", "receiver"), help="Check one side of a synthetic draft transfer")
    args = parser.parse_args()
    if args.paired_draft and not args.browser:
        parser.error("--paired-draft requires --browser")
    launcher = args.portable_launcher.resolve() if args.portable_launcher else None
    if launcher and not launcher.is_file():
        parser.error("The portable bundle launcher is missing")
    frontend = launcher.parent / "dist-sessions" if launcher else args.frontend_dist.resolve()
    if not (frontend / "index.html").is_file():
        parser.error("Build the standalone page with npm run build:sessions first")
    run(frontend, args.browser, args.paired_draft, launcher)
