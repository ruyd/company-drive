#!/bin/sh
# Builds the setup app for every platform into dist/ (run prepare.sh first for a new release).
set -e
cd "$(dirname "$0")"
V=$(cat payload/version.txt)
mkdir -p dist
b() { GOOS=$1 GOARCH=$2 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "dist/$3" .; echo "dist/$3 $(du -h "dist/$3" | cut -f1)"; }
b darwin arm64 "company-drive-admin-$V-mac-arm64"
b darwin amd64 "company-drive-admin-$V-mac-x64"
b windows arm64 "Company-Drive-Admin-$V-arm64.exe"
b windows amd64 "Company-Drive-Admin-$V-x64.exe"
b linux amd64 "company-drive-admin-$V-linux-x64"
