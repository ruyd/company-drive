#!/bin/bash
# Builds the Windows app on this Mac for both chips: windows/dist/company-drive-x64.exe and -arm64.exe.
# Company Drive Admin's prepare.sh bundles them; each drive serves them at /download/windows (with its address
# and a setup code written into the exe's setup slot, see api/src/winconfig.ts).
# Needs Rust with the two Windows targets and cargo-xwin (cargo install cargo-xwin). XWIN_ACCEPT_LICENSE=1
# accepts Microsoft's licence for the C runtime and SDK libraries cargo-xwin downloads.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=$(sed -n "s/.*APP_VERSION = '\(.*\)'.*/\1/p" ../api/src/version.ts)
sed -i '' "s/^version = \".*\"/version = \"$VERSION\"/" app/Cargo.toml
mkdir -p dist
for pair in aarch64:arm64 x86_64:x64; do
  triple="${pair%%:*}-pc-windows-msvc"; arch="${pair##*:}"
  (cd app && XWIN_ACCEPT_LICENSE=1 XWIN_ARCH=aarch64,x86_64 cargo xwin build --release --target "$triple" --quiet)
  cp "app/target/$triple/release/company-drive.exe" "dist/company-drive-$arch.exe"
  # the setup slot the drive fills in must be there exactly once (start and end marker)
  n=$(LC_ALL=C grep -a -o '#CDWIN1#' "dist/company-drive-$arch.exe" | wc -l | tr -d ' ')
  [[ "$n" == 2 ]] || { echo "setup slot missing or doubled in $arch ($n markers)" >&2; exit 1; }
done
echo "Built dist/company-drive-x64.exe ($(du -h dist/company-drive-x64.exe | cut -f1)) and dist/company-drive-arm64.exe ($(du -h dist/company-drive-arm64.exe | cut -f1)), version $VERSION"
