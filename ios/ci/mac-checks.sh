#!/usr/bin/env bash
# Runs on a Mac with Xcode 26 or later. Results go to out/ at the repository root.
set -uo pipefail
cd "$(dirname "$0")/../.."
out=$PWD/out; mkdir -p "$out"
work=$(mktemp -d)
# Simulators left running by an earlier build may hold a dead audio connection.
xcrun simctl shutdown all
{ sw_vers; xcodebuild -version; xcodebuild -showsdks; xcrun simctl list runtimes; xcrun simctl list devices available; } > "$out/environment.log" 2>&1

transcription() {
  swiftc -target arm64-apple-macos26.0 -swift-version 5 -parse-as-library \
    ios/Shared/WatchRecordingName.swift ios/TransMeet/WatchMemoStore.swift ios/TransMeet/RecordingFile.swift \
    ios/TransMeet/OnDeviceTranscriber.swift ios/Tests/OnDeviceTranscriberCheck.swift -o "$work/transcribe" &&
  say -v Yuna -o "$work/speech.aiff" '안녕하세요. 오늘 회의는 오후 세 시에 시작합니다. [[slnc 4000]] 다음 주 화요일까지 보고서를 보내 주세요.' &&
  "$work/transcribe" "$work/speech.aiff"
}
simulator() {
  DERIVED_DATA=$work/sim ios/verify.sh || return 1
  uitest TransMeetUITests iOS 'iPhone 17 Pro' com.hi-yoo.transmeet & local phoneui=$!
  uitest TransMeetWatchUITests watchOS 'Apple Watch Ultra 3 (49mm)' com.hi-yoo.transmeet.watchkitapp & local watchui=$!
  launch 'iPhone 17' "$work/sim/Build/Products/Debug-iphonesimulator/TransMeet.app" com.hi-yoo.transmeet iphone & local phone=$!
  launch 'Apple Watch Series 11 (46mm)' "$work/sim/Build/Products/Debug-watchsimulator/TransMeetWatch.app" com.hi-yoo.transmeet.watchkitapp watch & local watch=$!
  local result=0
  wait $phone || result=1
  wait $watch || result=1
  wait $phoneui || result=1
  wait $watchui || result=1
  return $result
}
# Looked up each time because running a test reinstalls the app in a new folder.
outbox() { echo "$(xcrun simctl get_app_container "$1" "$2" data 2>/dev/null)/Library/Application Support/Outbox"; }
# Speaks while the watch records, noting the size of the file being written.
watch_growth() {
  local start file
  until file=$(ls "$(outbox "$1" "$2")"/*.aac 2>/dev/null | head -1) && [ -n "$file" ]; do sleep 1; done
  start=$(date +%s)
  while :; do say -a 'BlackHole 2ch' -v Yuna '오늘 회의는 오후 세 시에 시작합니다.'; echo "$(($(date +%s) - start))s $(stat -f %z "$file") bytes"; done > "$out/watch-growth.log" 2>&1
}
# Presses the real buttons in a simulator.
uitest() {
  local device app=$work/sim/Build/Products/Debug-iphonesimulator/TransMeet.app data name bundle=$out/$1
  [ "$2" = iOS ] || app=$work/sim/Build/Products/Debug-watchsimulator/TransMeetWatch.app
  device=$(xcrun simctl list devices available | grep -F "    $3 (" | head -1 | grep -oE '[0-9A-F-]{36}') || { echo "error: no $3"; return 1; }
  xcrun simctl boot "$device"; xcrun simctl bootstatus "$device" >/dev/null
  xcrun simctl uninstall "$device" "$4" 2>/dev/null
  xcrun simctl install "$device" "$app" && xcrun simctl privacy "$device" grant microphone "$4"
  if [ "$2" = iOS ]; then
    data="$(xcrun simctl get_app_container "$device" "$4" data)/Library/Application Support/WatchRecordings"; mkdir -p "$data"
    say -v Yuna -o "$work/seed.aiff" '안녕하세요. 오늘 회의는 오후 세 시에 시작합니다.' &&
    afconvert -f adts -d aac@16000 -c 1 "$work/seed.aiff" "$work/seed.aac" || return 1
    name=1800000000000_00000000-0000-4000-8000-000000000001.aac
    cp "$work/seed.aac" "$data/$name"; touch "$data/$name.done"
    printf '{"text":"안녕하세요. 오늘 회의는 오후 3시에 시작합니다.","bytes":%s}' "$(stat -f %z "$data/$name")" > "$data/$name.json"
    cp "$work/seed.aac" "$data/1800000600000_00000000-0000-4000-8000-000000000002.aac"
  fi
  if [ "$2" = watchOS ]; then
    watch_growth "$device" "$4" & local growth=$!
  fi
  xcodebuild test -project ios/TransMeet.xcodeproj -scheme "$1" -destination "platform=$2 Simulator,id=$device" \
    -derivedDataPath "$work/$1" -resultBundlePath "$bundle.xcresult" CODE_SIGNING_ALLOWED=NO > "$bundle.log" 2>&1
  local result=$?
  if [ "$2" = watchOS ]; then
    kill $growth 2>/dev/null
    # macOS gives silence to a simulator nobody can approve for microphone use, so this
    # checks the file rather than the words. Real speech is covered by transcription().
    cp "$(outbox "$device" "$4")"/*.aac "$out/watch-recording.aac" &&
    "$work/transcribe" --file "$out/watch-recording.aac" || result=1
    local seconds sizes
    seconds=$(afinfo "$out/watch-recording.aac" | awk '/estimated duration/ {print int($3)}')
    sizes=$(awk '{print $2}' "$out/watch-growth.log" | sort -u | wc -l)
    echo "watch recording: ${seconds}s, $((sizes)) sizes seen while recording"
    [ "${seconds:-0}" -ge 38 ] && [ "$sizes" -ge 5 ] || { echo "error: watch recording is short or did not grow"; result=1; }
  fi
  xcrun xcresulttool export attachments --path "$bundle.xcresult" --output-path "$bundle-screens" >/dev/null 2>&1
  rm -rf "$bundle.xcresult"
  grep -E 'error:|Test Case.*(passed|failed)|TEST (SUCC|FAIL)' "$bundle.log" | cut -c1-400 | sort -u | head -20
  return $result
}
# Installs and opens an app, then checks it is still running a few seconds later.
launch() {
  local device pid
  device=$(xcrun simctl list devices available | grep -F "    $1 (" | head -1 | grep -oE '[0-9A-F-]{36}') || return 1
  xcrun simctl boot "$device"; xcrun simctl bootstatus "$device" >/dev/null &&
  xcrun simctl install "$device" "$2" || return 1
  pid=$(xcrun simctl launch "$device" "$3" | awk '{print $2}'); sleep 12
  xcrun simctl io "$device" screenshot "$out/$4.png"
  if [ -n "$pid" ] && kill -0 "$pid"; then echo "$4 app launched and stayed open"; else echo "error: $4 app exited"; return 1; fi
}
device() {
  xcodebuild -project ios/TransMeet.xcodeproj -scheme TransMeet -configuration Release \
    -destination 'generic/platform=iOS' -derivedDataPath "$work/device" CODE_SIGNING_ALLOWED=NO build
}
pids=()
for step in transcription simulator device; do
  "$step" > "$out/$step.log" 2>&1 & pids+=("$step:$!")
done
failed=0
for item in "${pids[@]}"; do
  if wait "${item#*:}"; then result=PASS; else result=FAIL; failed=1; fi
  echo "$result ${item%:*}" >> "$out/summary.log"
done
cat "$out/summary.log"
grep -hE 'error:|warning: .*\.swift|\.swift:.*warning:|BUILD ' "$out"/simulator.log "$out"/device.log | sort -u | head -60
tail -25 "$out/transcription.log"; tail -40 "$out/simulator.log"; cat "$out/watch-growth.log"
exit $failed
