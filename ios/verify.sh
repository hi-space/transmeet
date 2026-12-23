#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
swiftc -swift-version 6 -parse-as-library TransMeet/RecordingUpload.swift Tests/RecordingUploadTests.swift -o "$work/upload-tests"
"$work/upload-tests"
swiftc -swift-version 5 -parse-as-library TransMeet/RecordingFile.swift Tests/RecordingFileTests.swift -o "$work/file-tests"
"$work/file-tests"
swiftc -swift-version 6 -parse-as-library TransMeet/RecordingCoordinator.swift TransMeet/RecordingFile.swift Tests/RecordingCoordinatorTests.swift -o "$work/coordinator-tests"
"$work/coordinator-tests"
swiftc -swift-version 6 -parse-as-library Shared/WatchRecordingName.swift TransMeet/WatchMemoStore.swift Tests/WatchMemoStoreTests.swift -o "$work/watch-tests"
"$work/watch-tests"
# Builds the embedded watch app too, so Xcode needs the watchOS platform installed.
xcodebuild -project TransMeet.xcodeproj -scheme TransMeet -configuration Debug \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath "${DERIVED_DATA:-$work/DerivedData}" CODE_SIGNING_ALLOWED=NO build
