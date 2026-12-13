#!/bin/bash
# Publishes a built release on GitHub Releases: tag v<version> on main, with Company Drive Admin for every
# platform, the Mac installer and the Windows app. Admin checks the latest release at start (admin/update.go).
# Build first: mac/scripts/release.sh, windows/scripts/release.sh, admin/prepare.sh + admin/build.sh + admin/notarize.sh.
# Needs the gh CLI signed in to an account that can publish on the repo. Publishing is public: run it on purpose.
set -euo pipefail
cd "$(dirname "$0")/.."
V=$(sed -n "s/.*APP_VERSION = '\(.*\)'.*/\1/p" api/src/version.ts)
[[ "$(git status --porcelain | wc -l | tr -d ' ')" == 0 ]] || { echo "commit first" >&2; exit 1; }
git fetch -q origin
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] || { echo "push main first" >&2; exit 1; }

OUT=$(mktemp -d)
for f in "admin/dist/company-drive-admin-$V-mac-arm64" "admin/dist/company-drive-admin-$V-mac-x64" \
         "admin/dist/Company-Drive-Admin-$V-arm64.exe" "admin/dist/Company-Drive-Admin-$V-x64.exe" \
         "admin/dist/company-drive-admin-$V-linux-x64" "mac/build/release/Company-Drive-$V.dmg"; do
  [[ -f "$f" ]] || { echo "missing $f: build first" >&2; exit 1; }
  cp "$f" "$OUT/"
done
# the Mac Admin builds must be notarized (admin/notarize.sh) so macOS opens them without a warning
for f in "admin/dist/company-drive-admin-$V-mac-arm64" "admin/dist/company-drive-admin-$V-mac-x64"; do
  spctl -a -t open --context context:primary-signature "$f" 2>/dev/null || { echo "$f isn't notarized: run NOTARY_PROFILE=<profile> bash admin/notarize.sh" >&2; exit 1; }
done
cp windows/dist/company-drive-x64.exe "$OUT/Company-Drive-Windows-$V-x64.exe"
cp windows/dist/company-drive-arm64.exe "$OUT/Company-Drive-Windows-$V-arm64.exe"

PREV=$(git describe --tags --abbrev=0 2>/dev/null || true)
{
  echo "Set up or update your drive with **Company Drive Admin** (one file, nothing to install):"
  echo "Mac \`company-drive-admin-$V-mac-arm64\` (Apple chip) or \`-mac-x64\` (Intel), Windows \`Company-Drive-Admin-$V-x64.exe\` (or \`-arm64\`), Linux \`-linux-x64\`."
  echo "It puts version $V online on your own Cloudflare account. Members then get the apps from the drive's page (Get the Mac app / Get the Windows app)."
  echo
  echo "The Mac app (\`Company-Drive-$V.dmg\`, notarized) and the Windows app (\`Company-Drive-Windows-$V-*.exe\`, not signed yet) are here too, without a drive's address: connect them by hand."
  echo
  echo "## Changes"
  if [[ -n "$PREV" ]]; then git log --format='- %s' "$PREV..HEAD" | grep -v -E '^- [0-9]+\.[0-9]+\.[0-9]+$' || true
  else git log --format='- %s' -15 | grep -v -E '^- [0-9]+\.[0-9]+\.[0-9]+$' || true; fi
} > "$OUT/notes.md"

gh release create "v$V" --target main --title "Company Drive $V" --notes-file "$OUT/notes.md" "$OUT"/company-drive-admin-* "$OUT"/Company-Drive-*
echo "published v$V"
