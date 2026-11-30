#!/bin/sh
# Package the built executable and its notices as this machine's release tarball.
#   sh scripts/package.sh [OUT_DIR]   (default: dist/release)
# Writes OUT_DIR/iglo.memory-<os>-<arch>.tar.gz and a SHA256SUMS for OUT_DIR.
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
name=iglo.memory
built=dist/iglo.memory # scripts/build.sh output
out=${1:-dist/release}
fail() {
  printf 'package: %s\n' "$*" >&2
  exit 1
}
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-x64 machine='x86-64' ;;
  Linux-aarch64) platform=linux-arm64 machine='aarch64' ;;
  Darwin-x86_64) platform=darwin-x64 machine='x86_64' ;;
  Darwin-arm64) platform=darwin-arm64 machine='arm64' ;;
  *) fail "no release platform for $(uname -s) $(uname -m)" ;;
esac
if [ ! -x "$built" ] || [ ! -s dist/THIRD_PARTY_NOTICES.txt ]; then fail 'run sh scripts/build.sh first'; fi
file -b "$built" | grep -q "$machine" || fail "$built is not a $platform executable: $(file -b "$built")"
stage=$(mktemp -d "${TMPDIR:-/tmp}/iglo-package.XXXXXX")
trap 'rm -rf "$stage"' EXIT
cp "$built" "$stage/$name"
cp dist/THIRD_PARTY_NOTICES.txt "$stage/THIRD_PARTY_NOTICES.txt"
chmod 755 "$stage/$name"
chmod 644 "$stage/THIRD_PARTY_NOTICES.txt"
mkdir -p "$out"
# COPYFILE_DISABLE keeps macOS tar from adding AppleDouble metadata entries.
COPYFILE_DISABLE=1 tar -C "$stage" -czf "$out/$name-$platform.tar.gz" "$name" THIRD_PARTY_NOTICES.txt
cd "$out"
for archive in ./"$name"-*.tar.gz; do
  if command -v sha256sum >/dev/null 2>&1; then sum=$(sha256sum "$archive"); else sum=$(shasum -a 256 "$archive"); fi
  printf '%s  %s\n' "${sum%% *}" "${archive#./}"
done >SHA256SUMS
tar -tvzf "$name-$platform.tar.gz"
printf '%s/%s-%s.tar.gz\n' "$(pwd)" "$name" "$platform"
