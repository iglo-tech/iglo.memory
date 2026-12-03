#!/bin/sh
# Package the built executable, its license and its notices as this machine's release tarball.
#   sh scripts/package.sh [OUT_DIR]   (default: dist/release)
# Writes OUT_DIR/iglo.memory-<os>-<arch>.tar.gz, OUT_DIR/THIRD_PARTY_NOTICES.txt and a
# SHA256SUMS that covers the tarballs and the notices in OUT_DIR.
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
noticed=$(sed -n 's/^Bun runtime \([0-9][0-9.]*\)$/\1/p' dist/THIRD_PARTY_NOTICES.txt | head -n 1)
[ -n "$noticed" ] || fail 'dist/THIRD_PARTY_NOTICES.txt has no Bun runtime section'
# The notices describe the pinned Bun; an IGLO_MEMORY_BUN build embeds another runtime.
embedded=$(BUN_BE_BUN=1 "$built" --version) || fail "cannot read the Bun version embedded in $built"
[ "$embedded" = "$noticed" ] ||
  fail "$built embeds Bun $embedded, but the notices describe Bun $noticed; rebuild without IGLO_MEMORY_BUN"
# Every distribution carries the project license and its attribution notice.
for file in LICENSE NOTICE; do
  if [ ! -f "$file" ] || [ -L "$file" ] || [ ! -s "$file" ]; then fail "$file is missing or empty"; fi
done
file -b "$built" | grep -q "$machine" || fail "$built is not a $platform executable: $(file -b "$built")"
stage=$(mktemp -d "${TMPDIR:-/tmp}/iglo-package.XXXXXX")
trap 'rm -rf "$stage"' EXIT
cp "$built" "$stage/$name"
cp dist/THIRD_PARTY_NOTICES.txt LICENSE NOTICE "$stage/"
chmod 755 "$stage/$name"
chmod 644 "$stage/THIRD_PARTY_NOTICES.txt" "$stage/LICENSE" "$stage/NOTICE"
mkdir -p "$out"
# COPYFILE_DISABLE keeps macOS tar from adding AppleDouble metadata entries.
COPYFILE_DISABLE=1 tar -C "$stage" -czf "$out/$name-$platform.tar.gz" "$name" LICENSE NOTICE THIRD_PARTY_NOTICES.txt
# The notices are also a release asset of their own, so the release page links them.
cp dist/THIRD_PARTY_NOTICES.txt "$out/THIRD_PARTY_NOTICES.txt"
chmod 644 "$out/THIRD_PARTY_NOTICES.txt"
cd "$out"
for asset in ./"$name"-*.tar.gz ./THIRD_PARTY_NOTICES.txt; do
  if command -v sha256sum >/dev/null 2>&1; then sum=$(sha256sum "$asset"); else sum=$(shasum -a 256 "$asset"); fi
  printf '%s  %s\n' "${sum%% *}" "${asset#./}"
done >SHA256SUMS
tar -tvzf "$name-$platform.tar.gz"
printf '%s/%s-%s.tar.gz\n' "$(pwd)" "$name" "$platform"
