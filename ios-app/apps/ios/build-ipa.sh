#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")"
xcodegen generate
xcodebuild \
  -project Agent.xcodeproj \
  -scheme Agent \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -derivedDataPath build/DerivedData \
  CODE_SIGNING_ALLOWED=NO \
  build

staging=$(mktemp -d "$PWD/build/ipa.XXXXXXXX")
trap 'rm -rf "$staging"' EXIT
mkdir "$staging/Payload"
ditto build/DerivedData/Build/Products/Release-iphoneos/Agent.app "$staging/Payload/Agent.app"
ditto -c -k --keepParent "$staging/Payload" "$staging/Fairy-SideStore.ipa"
mv "$staging/Fairy-SideStore.ipa" build/Fairy-SideStore.ipa
printf '%s\n' "$PWD/build/Fairy-SideStore.ipa"
