#!/bin/bash
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
url=${COS_APP_URL:-http://127.0.0.1:${COS_PORT:-4517}}
identity=${COS_APP_SIGN:--}
id=${COS_APP_ID:-local.cos.mac}
name=${COS_APP_NAME:-CoS}
icon=${COS_APP_ICON:-$repo/src/web/public/favicon.svg}
out=${COS_APP_OUT:-$repo/dist/mac}
app=$out/$name.app
installed=/Applications/CoS.app

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$work/CoS.iconset"

swiftc -Osize -whole-module-optimization -parse-as-library -target "$(uname -m)-apple-macosx14.0" \
  ${COS_APP_SWIFTFLAGS:-} "$repo/mac/CoS.swift" "$repo/mac/Launcher.swift" ${COS_APP_EXTRA_SOURCE:+"$COS_APP_EXTRA_SOURCE"} -o "$app/Contents/MacOS/$name"
strip -x "$app/Contents/MacOS/$name"

swift "$repo/mac/icon.swift" "$icon" "$work/CoS.iconset"
iconutil -c icns "$work/CoS.iconset" -o "$app/Contents/Resources/CoS.icns"

plist=$app/Contents/Info.plist
plutil -create xml1 "$plist"
set_key() { plutil -replace "$1" "-$2" "$3" "$plist"; }
set_key CFBundleIdentifier string "$id"
set_key CFBundleName string "$name"
set_key CFBundleExecutable string "$name"
set_key CFBundleIconFile string CoS
set_key CFBundlePackageType string APPL
set_key CFBundleShortVersionString string 1.0
set_key CFBundleVersion string 1
set_key CFBundleDevelopmentRegion string ja
set_key CFBundleLocalizations json '["ja"]'
set_key LSMinimumSystemVersion string 14.0
set_key NSHighResolutionCapable bool YES
set_key NSAppTransportSecurity json '{"NSAllowsLocalNetworking":true}'
set_key CoSURL string "$url"

codesign --force --options runtime --sign "$identity" "$app"
codesign --verify --strict "$app"
echo "${app}（開く先: ${url}）"

if [ "${1:-}" = --install ]; then
  if [ -e "$installed" ] && [ "$(plutil -extract CFBundleIdentifier raw "$installed/Contents/Info.plist" 2>/dev/null)" != "$id" ]; then
    echo "${installed} は別のアプリなので、上書きしない" >&2
    exit 1
  fi
  rm -rf "$installed"
  ditto "$app" "$installed"
  echo "${installed} に入れた"
fi
