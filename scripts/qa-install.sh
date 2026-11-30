#!/bin/sh
# Exercise install.sh against local release directories, without network access.
#
#   sh scripts/qa-install.sh                 # fake assets: success, upgrade, tampering
#   sh scripts/qa-install.sh RELEASE_DIR     # also install and smoke-test real assets
#
# RELEASE_DIR holds iglo.memory-<os>-<arch>.tar.gz for this machine and SHA256SUMS.
# Set EXPECT_VERSION to require the installed executable to report that version.
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
name=iglo.memory
temp=$(mktemp -d "${TMPDIR:-/tmp}/iglo-install-qa.XXXXXX")
# Physical path: macOS TMPDIR has a symlinked ancestor, which credential storage rejects.
temp=$(cd "$temp" && pwd -P)
trap 'rm -rf "$temp"' EXIT
trap 'exit 1' HUP INT TERM

fail() {
  printf 'qa-install: FAIL: %s\n' "$*" >&2
  exit 1
}
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1; else shasum -a 256 "$1" | cut -d ' ' -f 1; fi
}
# install HOME_DIR ASSET_DIR [extra env assignments...]
install() {
  home=$1 assets=$2
  shift 2
  mkdir -p "$home"
  env -u IGLO_MEMORY_VERSION HOME="$home" XDG_DATA_HOME= PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    IGLO_MEMORY_DOWNLOAD_URL="file://$assets" IGLO_MEMORY_INSTALL_DIR="$home/bin" "$@" \
    sh "$root/install.sh" >"$temp/out" 2>&1
}

# Fake release for every platform, so the test does not depend on detection.
fake="$temp/fake"
mkdir -p "$fake/stage"
printf '#!/bin/sh\necho "{\\"version\\":\\"%s\\"}"\n' 0.0.0-fake >"$fake/stage/$name"
chmod 755 "$fake/stage/$name"
printf 'fake notices\n' >"$fake/stage/THIRD_PARTY_NOTICES.txt"
for platform in linux-x64 linux-arm64 darwin-x64 darwin-arm64; do
  tar -C "$fake/stage" -czf "$fake/$name-$platform.tar.gz" "$name" THIRD_PARTY_NOTICES.txt
done
(cd "$fake" && for f in ./*.tar.gz; do printf '%s  %s\n' "$(sha256 "$f")" "${f#./}"; done >SHA256SUMS)

home="$temp/home"
install "$home" "$fake" || {
  cat "$temp/out" >&2
  fail 'install of verified fake assets'
}
bin="$home/bin/$name"
[ -x "$bin" ] || fail 'installed executable missing'
case "$(ls -l "$bin")" in -rwxr-xr-x*) ;; *) fail "unexpected mode: $(ls -l "$bin")" ;; esac
"$bin" | grep -q 0.0.0-fake || fail 'installed executable output'
cmp -s "$home/.local/share/$name/THIRD_PARTY_NOTICES.txt" "$fake/stage/THIRD_PARTY_NOTICES.txt" ||
  fail 'notices not installed'
grep -q "export PATH=\"$home/bin:\$PATH\"" "$temp/out" || fail 'missing PATH guidance'
grep -q "$name init" "$temp/out" || fail 'missing next step'
before=$(sha256 "$bin")

# Reinstall over an existing executable; a bare version gains its v prefix.
install "$home" "$fake" IGLO_MEMORY_VERSION=0.0.0 || fail 'reinstall'
grep -q '(v0.0.0)' "$temp/out" || fail 'version normalization'

# Each refusal must leave the installed executable and its directory untouched.
refuse() {
  label=$1 expect=$2
  shift 2
  if install "$home" "$@"; then fail "$label was installed"; fi
  grep -Eq "$expect" "$temp/out" || {
    cat "$temp/out" >&2
    fail "$label: unexpected message"
  }
  [ "$(sha256 "$bin")" = "$before" ] || fail "$label replaced the executable"
  [ "$(ls -A "$home/bin")" = "$name" ] || fail "$label left files in the install directory"
}
tampered="$temp/tampered"
cp -R "$fake" "$tampered"
printf '#!/bin/sh\necho tampered\n' >"$tampered/stage/$name"
for platform in linux-x64 linux-arm64 darwin-x64 darwin-arm64; do
  tar -C "$tampered/stage" -czf "$tampered/$name-$platform.tar.gz" "$name" THIRD_PARTY_NOTICES.txt
done
refuse 'tampered tarball' 'checksum mismatch' "$tampered"
missing="$temp/missing"
cp -R "$fake" "$missing"
: >"$missing/SHA256SUMS"
refuse 'tarball without checksum entry' 'no entry' "$missing"
rm "$fake/SHA256SUMS"
refuse 'release without SHA256SUMS' 'download failed|cannot read' "$fake"
refuse 'invalid version' 'invalid IGLO_MEMORY_VERSION' "$fake" IGLO_MEMORY_VERSION='v1;rm'
refuse 'insecure URL' 'https:// or file://' "$fake" IGLO_MEMORY_DOWNLOAD_URL=http://example.invalid
printf '{"installer":"PASS","verifiedInstall":"PASS","tamperedRefused":"PASS","missingChecksumRefused":"PASS"}\n'

[ $# -gt 0 ] || exit 0

# Real release assets: install them, then smoke-test the installed executable.
assets=$(CDPATH='' cd -- "$1" && pwd)
home="$temp/real"
install "$home" "$assets" || {
  cat "$temp/out" >&2
  fail 'install of release assets'
}
bin="$home/bin/$name"
reported=$("$bin" --version)
printf '%s\n' "$reported"
if [ -n "${EXPECT_VERSION:-}" ]; then
  [ "$reported" = "{\"version\":\"$EXPECT_VERSION\"}" ] || fail "version $reported, expected $EXPECT_VERSION"
fi
repo="$temp/repo"
mkdir -p "$repo/.git/objects" "$repo/.git/refs"
printf 'ref: refs/heads/main\n' >"$repo/.git/HEAD"
run() {
  (cd "$repo" && env HOME="$home" PATH=/nonexistent "$@" </dev/null) >"$temp/out" 2>"$temp/err" || {
    cat "$temp/out" "$temp/err" >&2
    fail "$*"
  }
  cat "$temp/out"
}
run OPENROUTER_API_KEY=dummy-installer-key "$bin" init | grep -q '"credentialSource":"environment"' ||
  fail 'init with environment key'
run OPENROUTER_API_KEY= "$bin" prepare | grep -q '"chunks":0' || fail 'empty prepare'
run OPENROUTER_API_KEY= "$bin" search 'offline empty query' | grep -q '"results":\[\]' || fail 'empty search'
run OPENROUTER_API_KEY= "$bin" status | grep -q '"documents":0' || fail 'status'
run OPENROUTER_API_KEY= "$bin" gc >/dev/null
if grep -r dummy-installer-key "$repo" >/dev/null 2>&1; then fail 'key copied into repository'; fi
printf '{"installedSmoke":"PASS","commands":["--version","init","prepare","search","status","gc"]}\n'
