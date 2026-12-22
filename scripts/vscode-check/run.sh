#!/bin/sh
# Opens databases in the installed VS Code with a throwaway profile; the user's own settings are not touched.
#   scripts/vscode-check/run.sh <out.json> <file> [<file> ...]      SV_VSIX=<package> checks the packaged files
set -e
HERE="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$1"; shift
FILES="$(printf '%s:' "$@")"; FILES="${FILES%:}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
DEV="$HERE"
if [ -n "$SV_VSIX" ]; then
  unzip -q "$SV_VSIX" 'extension/*' -d "$TMP/package"
  DEV="$TMP/package/extension"
fi
APP="/Applications/Visual Studio Code.app/Contents/MacOS"
BIN="$APP/Electron"; [ -x "$BIN" ] || BIN="$APP/Code"
SV_FILES="$FILES" SV_OUT="$TMP/result.json" "$BIN" --extensionDevelopmentPath="$DEV" --extensionTestsPath="$HERE/scripts/vscode-check/index.js" \
  --user-data-dir="$TMP/user" --extensions-dir="$TMP/ext" --disable-workspace-trust --skip-welcome --skip-release-notes --disable-updates > "$TMP/log" 2>&1 || true
cp "$TMP/result.json" "$OUT"
cat "$OUT"
grep -q '"ok": true' "$OUT"
