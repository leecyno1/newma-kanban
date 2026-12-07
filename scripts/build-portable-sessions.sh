#!/bin/sh
set -eu

if [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
    echo '此构建脚本需要 macOS 和 Apple 芯片。' >&2
    exit 2
fi

case "${1:-}" in
    *.zip) ;;
    *) echo '用法：sh scripts/build-portable-sessions.sh <输出文件.zip>' >&2; exit 2 ;;
esac
output_dir=$(cd -- "$(dirname -- "$1")" && pwd -P)
output="$output_dir/$(basename -- "$1")"
if [ -e "$output" ] || [ -L "$output" ]; then
    echo "输出已存在：$output" >&2
    exit 2
fi

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
backend="$root/modules/workflow-center/backend"
python_version=3.12.16
python=$(uv python find --no-project --managed-python --no-python-downloads "$python_version") || {
    echo "构建机需先运行：uv python install $python_version" >&2
    exit 2
}
python_root=$(CDPATH='' cd -- "$(dirname -- "$python")/.." && pwd -P)
staging=$(mktemp -d "$output_dir/.newma-kanban.XXXXXX")
trap 'rm -rf "$staging"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

bundle="$staging/Newma Kanban"
runtime="$bundle/python"
site_packages="$runtime/lib/python3.12/site-packages"
mkdir -p "$runtime/bin" "$runtime/lib" "$staging/wheels"
cp "$python_root/bin/python3.12" "$runtime/bin/"
cp -R "$python_root/lib/." "$runtime/lib/"
# Install only the locked application dependencies into the shipped interpreter.
rm -rf "$site_packages"
uv export --project "$backend" --locked --no-dev --extra local-sessions --no-emit-project \
    --output-file "$staging/requirements.txt"
uv pip install --python "$runtime/bin/python3.12" --target "$site_packages" \
    --no-deps --require-hashes --only-binary :all: --link-mode copy -r "$staging/requirements.txt"
uv build "$backend" --wheel --python "$python" --out-dir "$staging/wheels"
uv pip install --python "$runtime/bin/python3.12" --target "$site_packages" \
    --no-deps --link-mode copy "$staging"/wheels/*.whl
rm -rf "$site_packages/bin"
"$runtime/bin/python3.12" -I -B -m newma_workflow.workflow_runtime.local_sessions --help >/dev/null

(cd "$root" && npm run build:sessions)
cp -R "$root/modules/workflow-center/dist-sessions" "$bundle/dist-sessions"
cp "$root/modules/workflow-center/LICENSE" "$bundle/LICENSE"
cp "$root/scripts/start-portable-sessions.command" "$bundle/启动看板.command"
chmod 755 "$bundle/启动看板.command"
cat > "$bundle/使用说明.txt" <<'EOF'
Newma 看板 · macOS Apple 芯片运行包

解压后双击「启动看板.command」，按窗口显示的本机地址打开浏览器。
独立打开看板时点击「连接本机」。DSH 默认连接 127.0.0.1:18989。
如该端口被占用，可关闭自己启动的旧看板，或在终端运行「启动看板.command」并附上新端口，
例如 28889，再到 DSH「看板设置」改用同一端口。
关闭终端窗口可停止看板。任务和回执保存在当前账户的 ~/.local/state/newma-workflow/。
默认不开启向原会话回复。不需另装 Python、Node、uv 或模型凭据。
EOF

ditto -c -k --keepParent --norsrc --noextattr --noqtn "$bundle" "$staging/bundle.zip"
# Publish the complete archive at once. An existing output is never replaced.
"$python" -I -c 'import os, sys; os.link(sys.argv[1], sys.argv[2])' "$staging/bundle.zip" "$output"
shasum -a 256 "$output"
