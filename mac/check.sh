#!/bin/bash
# 使い方: mac/check.sh <CoS の URL>。送信まで試すので、verify-cos の launch が立てた検証用のサーバーを渡す。
set -euo pipefail

server=${1:?CoS の URL を渡す}
repo=$(cd "$(dirname "$0")/.." && pwd)
id=local.cos.mac.check
out=${COS_CHECK_OUT:-$repo/artifacts/mac}
export COS_APP_OUT=$repo/dist/mac-check
app=$COS_APP_OUT/DevCoS.app
# 書類フォルダのような保護された場所は、起動したアプリから読み書きできない。一時ディレクトリでやりとりする。
work=$(mktemp -d)
cp "$repo/src/web/public/apple-touch-icon.png" "$work/paste.png"

COS_APP_ID=$id COS_APP_NAME=DevCoS COS_APP_ICON=$repo/mac/devcos.svg COS_APP_SWIFTFLAGS="-D CHECK" COS_APP_EXTRA_SOURCE=$repo/mac/check.swift "$repo/mac/build.sh"

forget() {
  defaults delete "$id" 2>/dev/null || true
  rm -rf "$HOME/Library/WebKit/$id" "$HOME/Library/Caches/$id" "$HOME/Library/HTTPStorages/$id"
}

run() {
  local scene=$1 url=$2 before after front
  before=$(lsappinfo front)
  : > "$work/$scene.log"
  open -n -g -W --stdout "$work/$scene.log" --env COS_CHECK="$scene" --env COS_CHECK_OUT="$work" --env COS_CHECK_REAL="$server" \
    --env COS_CHECK_IMAGE="$work/paste.png" "$app" --args -url "$url" -hotkey "control+option+command+f19"
  after=$(lsappinfo front)
  front="ok   前面のアプリが変わらない"
  [ "$before" = "$after" ] || front="FAIL 前面のアプリが変わった: $before → $after"
  echo "$front" >> "$work/$scene.log"
  printf '== %s\n%s\n' "$scene" "$(cat "$work/$scene.log")"
  grep -q '^ok' "$work/$scene.log" && ! grep -q '^FAIL' "$work/$scene.log"
}

forget
finish() {
  forget
  mkdir -p "$out"
  rm -f "$work/paste.png"
  cp "$work"/* "$out/"
  rm -rf "$work"
  echo "証拠: $out"
}
trap finish EXIT
first_then_restart() {
  local status=0
  run drive "$server" && grep -q '^drive: 全部通った' "$work/drive.log" && run restart "$server" || status=1
  run launcher "$server" || status=1
  return $status
}

jobs=()
first_then_restart & jobs+=($!)
run unreachable http://127.0.0.1:45179 & jobs+=($!)
status=0
for job in "${jobs[@]}"; do wait "$job" || status=1; done
exit $status
