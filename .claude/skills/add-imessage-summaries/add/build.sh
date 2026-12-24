#!/bin/bash
# Builds the release binaries (what install.sh installs) and test builds.
# Run as yourself from the NanoClaw project root. Output: dist/imsg-reader/ (or $BUILD_DIR).
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
OUT="${BUILD_DIR:-$PWD/dist/imsg-reader}"
[[ $EUID -ne 0 ]] || { echo "Build as yourself, not with sudo." >&2; exit 1; }
mkdir -p "$OUT/release" "$OUT/test"
SHARED=("$SRC"/Sources/Shared/*.swift)
# Built for the oldest macOS the skill supports, so a build on macOS 27 still runs on 26
# and anything newer than 26 has to be checked with #available.
TARGET=(-target arm64-apple-macos26.0)

swiftc -O "${TARGET[@]}" -o "$OUT/release/imsg-reader" "${SHARED[@]}" "$SRC"/Sources/Reader/*.swift
swiftc -O "${TARGET[@]}" -o "$OUT/release/imsg-reader-config" "${SHARED[@]}" "$SRC"/Sources/ConfigTool/*.swift
swiftc -O "${TARGET[@]}" -D TESTING -o "$OUT/test/imsg-reader" "${SHARED[@]}" "$SRC"/Sources/Reader/*.swift
swiftc -O "${TARGET[@]}" -D TESTING -o "$OUT/test/imsg-reader-config" "${SHARED[@]}" "$SRC"/Sources/ConfigTool/*.swift

# Ad-hoc signature with the hardened runtime: no debugger attach, no injected libraries,
# and macOS ties the Full Disk Access grant to this exact build.
codesign -s - -f -o runtime --identifier com.nanoclaw.imsg-reader "$OUT/release/imsg-reader"
codesign -s - -f -o runtime --identifier com.nanoclaw.imsg-reader-config "$OUT/release/imsg-reader-config"
codesign -s - -f -o runtime --identifier com.nanoclaw.imsg-reader.test "$OUT/test/imsg-reader"
codesign -s - -f -o runtime --identifier com.nanoclaw.imsg-reader-config.test "$OUT/test/imsg-reader-config"

shasum -a 256 "$OUT/release/imsg-reader" "$OUT/release/imsg-reader-config"
