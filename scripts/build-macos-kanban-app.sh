#!/bin/sh
set -eu

if [ "$#" -ne 4 ] || [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
    echo '用法（Apple 芯片 Mac）：sh scripts/build-macos-kanban-app.sh <便携包.zip> <SHA-256> <版本> <输出.zip>' >&2
    exit 2
fi

portable=$1
expected=$2
version=$3
if ! printf '%s\n' "$expected" | grep -Eq '^[0-9a-f]{64}$' ||
   ! printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    echo '请提供小写 SHA-256 和三段数字版本。' >&2
    exit 2
fi
case "$4" in
    *.zip) ;;
    *) echo '输出文件扩展名需为 .zip。' >&2; exit 2 ;;
esac
output_dir=$(CDPATH='' cd -- "$(dirname -- "$4")" && pwd -P)
output="$output_dir/$(basename -- "$4")"
if [ -e "$output" ] || [ -L "$output" ]; then
    echo "输出已存在：$output" >&2
    exit 2
fi

identity=${NEWMA_KANBAN_DEVELOPER_ID:-}
profile=${NEWMA_KANBAN_NOTARY_PROFILE:-}
if [ -n "$identity" ] || [ -n "$profile" ]; then
    if [ -z "$identity" ] || [ -z "$profile" ]; then
        echo '正式构建需要同时配置 Developer ID Application 和公证凭据名称。' >&2
        exit 2
    fi
    if ! security find-identity -v -p codesigning | awk -v identity="$identity" \
        '/Developer ID Application:/ && $2 == identity { found=1 } END { exit !found }'; then
        echo '未找到指定的 Developer ID Application 签名身份。请使用证书的 SHA-1 指纹。' >&2
        exit 2
    fi
fi

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
staging=$(mktemp -d "$output_dir/.newma-kanban-app.XXXXXX")
trap 'rm -rf "$staging"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cp -- "$portable" "$staging/input.zip"
actual=$(shasum -a 256 "$staging/input.zip" | awk '{print $1}')
if [ "$actual" != "$expected" ]; then
    echo '便携包 SHA-256 不匹配。' >&2
    exit 1
fi
ditto -x -k "$staging/input.zip" "$staging/input"

app="$staging/Newma 看板 $version.app"
contents="$app/Contents"
resources="$contents/Resources"
mkdir -p "$contents/MacOS" "$resources"
for item in python dist-sessions LICENSE; do
    mv -- "$staging/input/Newma Kanban/$item" "$resources/"
done

cat > "$contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>com.newma.kanban.runtime</string>
  <key>CFBundleName</key><string>Newma 看板</string>
  <key>CFBundleDisplayName</key><string>Newma 看板</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>NewmaKanban</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
EOF
plutil -lint "$contents/Info.plist"
xcrun swiftc -parse-as-library -target arm64-apple-macos13.0 -O \
    "$root/scripts/macos-kanban-launcher.swift" -o "$contents/MacOS/NewmaKanban"

sign() {
    if [ -n "$identity" ]; then
        codesign --force --sign "$identity" --options runtime --timestamp "$1"
    else
        codesign --force --sign - "$1"
    fi
}

find "$resources/python" -type f \( -name '*.so' -o -name '*.dylib' -o -perm -100 \) -print |
while IFS= read -r file_path; do
    case "$(file -b "$file_path")" in
        *Mach-O*) sign "$file_path" ;;
    esac
done
sign "$app"
codesign --verify --deep --strict "$app"

archive="$staging/runtime.zip"
zip_app() {
    ditto -c -k --keepParent "$app" "$archive"
}
zip_app
if [ -n "$identity" ]; then
    xcrun notarytool submit "$archive" --keychain-profile "$profile" --wait --output-format json > "$staging/notary.json"
    if [ "$(plutil -extract status raw -expect string -o - "$staging/notary.json")" != Accepted ]; then
        cat "$staging/notary.json" >&2
        exit 1
    fi
    xcrun stapler staple "$app"
    xcrun stapler validate "$app"
    spctl --assess --type execute "$app"
    rm "$archive"
    zip_app
    ditto -x -k "$archive" "$staging/check"
    xcrun stapler validate "$staging/check/$(basename "$app")"
else
    echo '本机验收包使用临时签名。公开分发前需使用 Developer ID 签名并完成公证。'
fi
ln "$archive" "$output"
shasum -a 256 "$output"
