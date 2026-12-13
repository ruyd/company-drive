#!/bin/bash
# Signs the Mac builds of Company Drive Admin with the Developer ID (hardened runtime, timestamp) and notarizes them,
# so macOS opens them without the "unidentified developer" warning. A bare program can't be stapled: macOS checks
# the notarization online the first time it opens. Run after build.sh:
#   NOTARY_PROFILE=<profile> bash notarize.sh          (profile: xcrun notarytool store-credentials, see mac/scripts/release.sh)
#   SKIP_NOTARIZE=1 bash notarize.sh                   (sign only)
set -euo pipefail
cd "$(dirname "$0")"
V=$(cat payload/version.txt)
IDENTITY="Developer ID Application"
for f in "dist/company-drive-admin-$V-mac-arm64" "dist/company-drive-admin-$V-mac-x64"; do
  codesign --force --sign "$IDENTITY" --options runtime --timestamp --identifier dev.ruy.companydrive.admin "$f"
  codesign --verify --strict "$f"
  if [[ "${SKIP_NOTARIZE:-0}" != 1 ]]; then
    : "${NOTARY_PROFILE:?set NOTARY_PROFILE (or SKIP_NOTARIZE=1)}"
    zip="$(mktemp -d)/$(basename "$f").zip"
    ditto -c -k --keepParent "$f" "$zip"
    result=$(xcrun notarytool submit "$zip" --keychain-profile "$NOTARY_PROFILE" --wait --output-format json)
    status=$(printf '%s' "$result" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("status",""))')
    if [[ "$status" != Accepted ]]; then
      id=$(printf '%s' "$result" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))')
      xcrun notarytool log "$id" --keychain-profile "$NOTARY_PROFILE" >&2
      echo "notarization of $f: $status" >&2
      exit 1
    fi
    echo "$f: signed and notarized"
  else
    echo "$f: signed"
  fi
done
