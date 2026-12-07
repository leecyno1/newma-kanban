#!/bin/sh
set -eu

if [ "$#" -gt 1 ]; then
    echo '用法：启动看板.command [端口]' >&2
    exit 2
fi
port=${1-18989}
case "$port" in
    ''|*[!0-9]*) echo '端口必须为 1 到 65535。' >&2; exit 2 ;;
esac
if [ "${#port}" -gt 5 ] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
    echo '端口必须为 1 到 65535。' >&2
    exit 2
fi

bundle=$(CDPATH='' cd -- "$(/usr/bin/dirname -- "$0")" && pwd -P)
printf '看板准备就绪后，请打开 http://127.0.0.1:%s/mod-runtime/workflow-center/?workspace=sessions&source=local\n' "$port"
exec "$bundle/python/bin/python3.12" -I -B -m newma_workflow.workflow_runtime.local_sessions \
    --frontend-dist "$bundle/dist-sessions" --port "$port"
