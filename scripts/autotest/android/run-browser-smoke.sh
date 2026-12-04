#!/usr/bin/env bash
# Standalone stand-in for the OEM browser, installed only on a disposable AOSP emulator.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
wrk=$(mktemp -d)
trap 'rm -rf "$wrk"' EXIT
tools="$ANDROID_HOME/build-tools/35.0.0"
platform="$ANDROID_HOME/platforms/android-34/android.jar"
if [ ! -f "$platform" ]; then
  "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --install "platforms;android-34"
fi
if [ ! -x "$tools/d8" ]; then
  "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --install "build-tools;35.0.0"
fi
mkdir -p "$wrk/classes" "$wrk/dex"
cat > "$wrk/AndroidManifest.xml" <<'XML'
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.vivo.musicwidgetmix">
  <uses-sdk android:minSdkVersion="28" android:targetSdkVersion="34" />
  <queries><package android:name="com.luna.music"/></queries>
  <application android:label="Browser fixture">
    <activity android:name=".BrowserSmokeActivity" android:exported="true"/>
  </application>
</manifest>
XML
javac --release 8 -classpath "$platform" -d "$wrk/classes" "$here/BrowserSmokeActivity.java"
jar cf "$wrk/classes.jar" -C "$wrk/classes" .
"$tools/d8" --min-api 28 --lib "$platform" --output "$wrk/dex" "$wrk/classes.jar"
"$tools/aapt" package -f -M "$wrk/AndroidManifest.xml" -I "$platform" -F "$wrk/unsigned.apk"
(cd "$wrk/dex" && "$tools/aapt" add "$wrk/unsigned.apk" classes.dex)
"$tools/apksigner" sign --ks android/app/debug.keystore --ks-pass pass:android \
  --key-pass pass:android --ks-key-alias androiddebugkey --out "$wrk/browser.apk" "$wrk/unsigned.apk"
adb install "$wrk/browser.apk"
# am stop-app kills the process without relying on the force-stop stopped bit.
adb shell am start -W -n com.luna.music/com.lxwalnut.music.mobile.MainActivity
adb shell am stop-app com.luna.music
if adb shell pidof com.luna.music; then
  echo "Playback process still exists before the cold bind" >&2
  exit 1
fi
adb logcat -c
adb shell am start -W -n com.vivo.musicwidgetmix/.BrowserSmokeActivity
for i in $(seq 1 40); do
  adb logcat -d -v brief -s LxBrowserSmoke:I RNTrackPlayer:D LxVivoCardProbe:I > "$wrk/log"
  if grep -Fq 'cold playback starting TrackPlayer headless task' "$wrk/log"; then break; fi
  sleep 1
done
cat "$wrk/log"
grep -Fq 'connected to TrackPlayer' "$wrk/log"
grep -Fq 'playback control source=session command=play' "$wrk/log"
python3 - "$wrk/log" <<'PY'
import sys
log = open(sys.argv[1]).read()
assert log.count("cold playback starting TrackPlayer headless task") == 1, log
assert log.index("connected to TrackPlayer") < log.index("sending explicit Play") < log.index(
    "cold playback starting TrackPlayer headless task"), log
assert "playback control source=session command=pause" not in log, log
PY
# The fixture intentionally has no saved track. This tests the native start, not audible resume.
adb shell am force-stop com.vivo.musicwidgetmix
adb shell am force-stop com.luna.music
echo 'ColdBrowserSmoke: PASS'
