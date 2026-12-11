#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
app_root="$(cd -- "$script_dir/.." && pwd)"
app_name="MacProjectManager"
install_path="/Applications/$app_name.app"
local_bundle="$app_root/.build/release/$app_name.app"

process_pattern="[M]acProjectManager.app/Contents/MacOS/$app_name"
pkill -f "$process_pattern" 2>/dev/null || true
for _ in {1..20}; do
  if ! pgrep -f "$process_pattern" >/dev/null; then
    break
  fi
  sleep 0.1
done

if [[ ! -x "$install_path/Contents/MacOS/$app_name" && ! -x "$local_bundle/Contents/MacOS/$app_name" ]]; then
  "$script_dir/build-app.sh"
fi

if [[ -x "$install_path/Contents/MacOS/$app_name" ]]; then
  open -n "$install_path"
else
  open -n "$local_bundle"
fi
