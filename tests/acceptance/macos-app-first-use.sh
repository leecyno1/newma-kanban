#!/bin/sh
set -eu
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

if [ "$#" -ne 1 ] || [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
    echo '用法（Apple 芯片 Mac）：sh tests/acceptance/macos-app-first-use.sh <首次使用候选.zip>' >&2
    exit 2
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/newma-kanban-app-test.XXXXXX")
app_pid=
stop_app() {
    if [ -n "$app_pid" ]; then
        kill -TERM "$app_pid" 2>/dev/null || :
        wait "$app_pid" || :
        app_pid=
    fi
}
cleanup() {
    stop_app
    rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

origin=http://127.0.0.1:18990
if lsof -nP -iTCP:18990 -sTCP:LISTEN > /dev/null; then
    echo '18990 已有服务，先在空闲环境验收。' >&2
    exit 2
fi
ditto -x -k "$1" "$work/previous"
set -- "$work/previous/"*.app
test "$#" -eq 1
test -d "$1"
app=$1
codesign --verify --deep --strict "$app"
launcher="$app/Contents/MacOS/NewmaKanban"
state="$work/空白用户/任务数据"
home="$work/空白用户"
mkdir -p "$home"
newma_task_id=macos-app-acceptance

start_app() {
    env -i HOME="$home" PATH="$PATH" "$launcher" --test-state "$state" &
    app_pid=$!
    remaining=20
    while ! curl --silent --fail --max-time 1 "$origin/api/local-session-connection" -o "$work/connection.json"; do
        if ! kill -0 "$app_pid" 2>/dev/null || [ "$remaining" -le 0 ]; then
            if [ -f "$state/kanban-startup.log" ]; then cat "$state/kanban-startup.log" >&2; fi
            return 1
        fi
        remaining=$((remaining - 1))
        sleep 1
    done
    test "$(plutil -extract repliesEnabled raw -o - "$work/connection.json")" = false
    token=$(plutil -extract token raw -o - "$work/connection.json")
    curl --silent --fail --max-time 3 "$origin/mod-runtime/workflow-center/?workspace=sessions&source=local" \
        -o "$work/board.html"
}

read_board() {
    curl --silent --fail --max-time 3 -H "X-Local-Session-Token: $token" \
        "$origin/api/local-sessions/board" -o "$work/board.json"
}

start_app
read_board
test "$(sqlite3 "$state/kanban-tasks.sqlite3" 'SELECT count(*) FROM board_tasks;')" = 0
status=$(curl --silent --max-time 3 -o "$work/task.json" -w '%{http_code}' -X POST \
    -H "X-Local-Session-Token: $token" -H 'Content-Type: application/json' \
    --data "{\"id\":\"$newma_task_id\",\"title\":\"macOS 安装验收待办\"}" "$origin/api/local-sessions/tasks")
test "$status" = 201
test "$(plutil -extract id raw -o - "$work/task.json")" = "$newma_task_id"
stop_app

# Simulate a newer bundle failing to start its bundled interpreter. Install it
# beside the prior bundle, so the failed update cannot overwrite the executable.
failed="$work/Newma 看板 failed.app"
ditto "$app" "$failed"
rm "$failed/Contents/Resources/python/bin/python3.12"
if env -i HOME="$home" PATH="$PATH" "$failed/Contents/MacOS/NewmaKanban" --test-state "$state" \
    > "$work/update.log" 2>&1; then
    echo '故障候选意外启动。' >&2
    exit 1
fi
test -s "$work/update.log"
test "$(sqlite3 "$state/kanban-tasks.sqlite3" 'SELECT id FROM board_tasks;')" = "$newma_task_id"

start_app
read_board
test "$(plutil -extract tasks.0.id raw -o - "$work/board.json")" = "$newma_task_id"
test "$(sqlite3 "$state/kanban-tasks.sqlite3" 'PRAGMA integrity_check; SELECT count(*) FROM board_tasks; SELECT count(*) FROM board_runs;')" = 'ok
1
0'
test "$(sqlite3 "$state/local-session-receipts.sqlite3" 'PRAGMA integrity_check; SELECT count(*) FROM receipts;')" = 'ok
0'
echo 'PASS: macOS app empty-state install, first task, failed update, previous app reopened the same task.'
