#!/usr/bin/env bash
# Builds a Developer ID signed, notarized and stapled DMG: build/release/Company-Drive-<version>.dmg
# (the app plus an Applications shortcut to drag it onto), and the template drives serve:
# build/release/Company-Drive-<version>-template.dmg, uncompressed and not signed itself (the app inside
# is signed and stapled), with a 4 KB .setup.config placeholder each drive fills with its address and a
# setup code at download (api/src/dmgconfig.ts). A SKIP_NOTARIZE build names it -template-local.dmg, so
# Company Drive Admin never ships it.
#
# One-time setup (stores your App Store Connect API key in the keychain):
#   xcrun notarytool store-credentials <profile> --key AuthKey_XXXX.p8 --key-id XXXX --issuer <issuer-uuid>
# Then:
#   NOTARY_PROFILE=<profile> mac/scripts/release.sh
# SKIP_NOTARIZE=1 signs without notarizing (local testing only: other Macs will refuse to open it).
set -euo pipefail
cd "$(dirname "$0")/.."

export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
IDENTITY="Developer ID Application"
APP_NAME="Company Drive"
INSTALL_NAME="Connect Drive"   # the app's file name in the installer; it takes the drive's name once connected
VOLUME_NAME="Install Drive"   # the installer disk Finder shows while it is open (same for every drive)
OUT=build/release
# Build number from the version (0.2.16 -> 20160): always rising with releases, whatever the git history.
# (It counted commits until the public repo started a fresh history; 0.2.15 was build 47.)
# Updates and the self-rename compare it. Override only for update tests.
MARKETING=$(sed -n 's/.*MARKETING_VERSION: "\(.*\)"/\1/p' project.yml)
IFS=. read -r V_MAJOR V_MINOR V_PATCH <<< "$MARKETING"
BUILD_NUMBER=${BUILD_NUMBER:-$(( V_MAJOR * 1000000 + V_MINOR * 10000 + V_PATCH * 10 ))}

if [[ "${SKIP_NOTARIZE:-0}" != 1 && -z "${NOTARY_PROFILE:-}" ]]; then
  echo "Set NOTARY_PROFILE (see the top of this script), or SKIP_NOTARIZE=1 for a local test build." >&2
  exit 1
fi

notarize() {
  local file=$1 result id status
  echo "Notarizing $(basename "$file")…"
  result=$(xcrun notarytool submit "$file" --keychain-profile "$NOTARY_PROFILE" --wait --output-format json)
  id=$(plutil -extract id raw - <<<"$result")
  status=$(plutil -extract status raw - <<<"$result")
  if [[ "$status" != "Accepted" ]]; then
    echo "Notarization $status. Apple's log:" >&2
    xcrun notarytool log "$id" --keychain-profile "$NOTARY_PROFILE" >&2
    exit 1
  fi
}

rm -rf "$OUT"
mkdir -p "$OUT"

xcodegen generate --quiet
xcodebuild -project CompanyDrive.xcodeproj -scheme CompanyDrive -configuration Release \
  -derivedDataPath "$OUT/dd" CURRENT_PROJECT_VERSION="$BUILD_NUMBER" OTHER_CODE_SIGN_FLAGS=--timestamp build -quiet

APP="$OUT/$APP_NAME.app"
ditto "$OUT/dd/Build/Products/Release/$APP_NAME.app" "$APP"
VERSION=$(/usr/libexec/PlistBuddy -c "Print CFBundleShortVersionString" "$APP/Contents/Info.plist")
DMG="$OUT/Company-Drive-$VERSION.dmg"

codesign --verify --strict --deep "$APP"
# A release must not carry the debugger entitlement (notarization refuses it).
for bin in "$APP" "$APP/Contents/PlugIns/DriveExtension.appex"; do
  if codesign -d --entitlements - "$bin" 2>/dev/null | grep -q get-task-allow; then
    echo "$bin has get-task-allow: not a release build" >&2; exit 1
  fi
done

if [[ "${SKIP_NOTARIZE:-0}" != 1 ]]; then
  # Staple the app too, so it opens offline after being copied out of the DMG.
  ditto -c -k --keepParent "$APP" "$OUT/app.zip"
  notarize "$OUT/app.zip"
  xcrun stapler staple -q "$APP"
fi

mkdir "$OUT/dmg"
ditto "$APP" "$OUT/dmg/$INSTALL_NAME.app"   # renaming keeps the signature and the stapled ticket
ln -s /Applications "$OUT/dmg/Applications"
hdiutil create -volname "$VOLUME_NAME" -srcfolder "$OUT/dmg" -fs HFS+ -format UDZO -ov -quiet "$DMG"
codesign --sign "$IDENTITY" --timestamp "$DMG"

if [[ "${SKIP_NOTARIZE:-0}" != 1 ]]; then
  notarize "$DMG"
  xcrun stapler staple -q "$DMG"
  spctl --assess --type execute -vv "$APP"
  spctl --assess --type open --context context:primary-signature -vv "$DMG"
fi

# The template: same contents plus the placeholder (marker at both ends, as dmgconfig.ts expects)
TEMPLATE="$OUT/Company-Drive-$VERSION-template.dmg"
[[ "${SKIP_NOTARIZE:-0}" == 1 ]] && TEMPLATE="$OUT/Company-Drive-$VERSION-template-local.dmg"
python3 -c "import sys; m=b'#CDCFG1#'; open(sys.argv[1],'wb').write(m + b' '*(4096-2*len(m)) + m)" "$OUT/dmg/.setup.config"
hdiutil create -volname "$VOLUME_NAME" -srcfolder "$OUT/dmg" -fs HFS+ -format UDRO -ov -quiet "$TEMPLATE"
hdiutil verify -quiet "$TEMPLATE"

echo "Built $DMG ($(du -h "$DMG" | cut -f1)) and $TEMPLATE ($(du -h "$TEMPLATE" | cut -f1)), version $VERSION ($BUILD_NUMBER)"
