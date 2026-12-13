#!/bin/sh
# Release step: build the drive's Worker once and copy everything the setup app carries into payload/
# (the Worker bundle, the web app, the database migrations, the wizard's page). Needs Node and the api/ packages;
# the setup app itself needs neither.
set -e
cd "$(dirname "$0")"
rm -rf payload && mkdir -p payload/worker payload/web payload/migrations payload/wizard
(cd ../api && env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID WRANGLER_HIDE_BANNER=true \
  npx wrangler deploy --dry-run --outdir ../admin/payload/worker >/dev/null)
rm -f payload/worker/README.md payload/worker/index.js.map
cp -R ../web/. payload/web/
cp ../api/migrations/*.sql payload/migrations/
cp wizard/index.html wizard/wizard.js payload/wizard/
sed -n "s/.*APP_VERSION = '\(.*\)'.*/\1/p" ../api/src/version.ts > payload/version.txt
sed -n 's/^compatibility_date = "\(.*\)"/\1/p' ../api/wrangler.toml > payload/compatibility_date.txt
# The Mac app of the same version, served by every drive this release sets up or updates (/download/mac).
# Build it first with mac/scripts/release.sh (notarized): the template DMG, which each drive fills with
# its address and a setup code at download. A local test build (-template-local.dmg) is never picked.
DMG="../mac/build/release/Company-Drive-$(cat payload/version.txt)-template.dmg"
if [ -f "$DMG" ]; then
  mkdir -p payload/web/downloads && cp "$DMG" payload/web/downloads/install-drive.dmg
  echo "Mac app: $DMG"
else
  echo "warning: no $DMG; drives from this build fall back to a DMG in their bucket, if any" >&2
fi
# The Windows app (built with windows/scripts/release.sh), served at /download/windows?arch=x64|arm64.
if [ -f ../windows/dist/company-drive-x64.exe ] && [ -f ../windows/dist/company-drive-arm64.exe ]; then
  mkdir -p payload/web/downloads
  cp ../windows/dist/company-drive-x64.exe ../windows/dist/company-drive-arm64.exe payload/web/downloads/
  echo "Windows app: ../windows/dist/company-drive-{x64,arm64}.exe"
else
  echo "warning: no Windows app in ../windows/dist; drives from this build won't offer it" >&2
fi
echo "payload: $(du -sh payload | cut -f1), version $(cat payload/version.txt)"
