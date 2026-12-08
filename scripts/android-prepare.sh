#!/usr/bin/env bash
# Run after `tauri android init`: adds the multicast lock and network permissions FlowPatch needs.
set -euo pipefail
cd "$(dirname "$0")/../src-tauri"
APP=gen/android/app/src/main
ACT=$(find "$APP/java" -name MainActivity.kt | head -1)
[ -n "$ACT" ] || { echo "MainActivity.kt not found - run 'npx @tauri-apps/cli@2 android init' first" >&2; exit 1; }
cp android/MainActivity.kt "$ACT"
MAN=$APP/AndroidManifest.xml
for perm in CHANGE_WIFI_MULTICAST_STATE ACCESS_WIFI_STATE ACCESS_NETWORK_STATE; do
  grep -q "android.permission.$perm" "$MAN" || sed -i "s#<application#<uses-permission android:name=\"android.permission.$perm\" />\n    <application#" "$MAN"
done
# The FlowPatch app icon (from `tauri icon`, with an adaptive-icon foreground) over the template's default.
cp -r icons/android/. "$APP/res/"
# Android 10: allow writing exports to Download/FlowPatch.
grep -q requestLegacyExternalStorage "$MAN" || sed -i 's#<application#<application android:requestLegacyExternalStorage="true"#' "$MAN"
echo "Android project prepared: $ACT"
grep -n "uses-permission\|requestLegacy" "$MAN"
