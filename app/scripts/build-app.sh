#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
app_root="$(cd -- "$script_dir/.." && pwd)"
cd "$app_root"

app_name="MacProjectManager"
bundle_id="dev.stefan.MacProjectManager"
release_dir=".build/release"
bundle_path="$release_dir/$app_name.app"
executable_path="$release_dir/$app_name"
install_path="/Applications/$app_name.app"

swift build -c release

rm -rf "$bundle_path"
mkdir -p "$bundle_path/Contents/MacOS"
mkdir -p "$bundle_path/Contents/Resources"

cp "$executable_path" "$bundle_path/Contents/MacOS/$app_name"

plist="$bundle_path/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Clear dict" "$plist" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Add :CFBundleDevelopmentRegion string en" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleExecutable string $app_name" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string $bundle_id" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleInfoDictionaryVersion string 6.0" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleName string $app_name" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundlePackageType string APPL" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string 0.1.0" "$plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleVersion string 1" "$plist"
/usr/libexec/PlistBuddy -c "Add :LSMinimumSystemVersion string 13.0" "$plist"
/usr/libexec/PlistBuddy -c "Add :LSUIElement bool true" "$plist"
/usr/libexec/PlistBuddy -c "Add :NSHighResolutionCapable bool true" "$plist"

codesign --force --deep --sign - "$bundle_path" >/dev/null 2>&1 || true

if [[ -w "/Applications" ]]; then
  rm -rf "$install_path"
  cp -R "$bundle_path" "$install_path"
  echo "Built and installed $install_path"
else
  echo "Built $bundle_path"
fi
