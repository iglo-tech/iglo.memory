#!/bin/sh
# Exercise install.sh against local release directories, without network access.
#
#   sh scripts/qa-install.sh                 # fake assets: success, upgrade, tampering
#   sh scripts/qa-install.sh RELEASE_DIR     # also install and smoke-test real assets
#
# RELEASE_DIR holds iglo.memory-<os>-<arch>.tar.gz for this machine, THIRD_PARTY_NOTICES.txt
# and SHA256SUMS.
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

# Fake release for every supported platform, so the test does not depend on detection.
platforms='linux-x64 darwin-arm64'
fake="$temp/fake"
mkdir -p "$fake/stage"
printf '#!/bin/sh\necho "{\\"version\\":\\"%s\\"}"\n' 0.0.0-fake >"$fake/stage/$name"
chmod 755 "$fake/stage/$name"
printf 'fake notices\n' >"$fake/stage/THIRD_PARTY_NOTICES.txt"
printf 'fake license\n' >"$fake/stage/LICENSE"
printf 'fake notice\n' >"$fake/stage/NOTICE"
for platform in $platforms; do
  tar -C "$fake/stage" -czf "$fake/$name-$platform.tar.gz" "$name" LICENSE NOTICE THIRD_PARTY_NOTICES.txt
done
# Like a release: the notices are also an asset of their own, listed in SHA256SUMS.
cp "$fake/stage/THIRD_PARTY_NOTICES.txt" "$fake/THIRD_PARTY_NOTICES.txt"
(cd "$fake" && for f in ./*.tar.gz ./THIRD_PARTY_NOTICES.txt; do printf '%s  %s\n' "$(sha256 "$f")" "${f#./}"; done >SHA256SUMS)

home="$temp/home"
install "$home" "$fake" || {
  cat "$temp/out" >&2
  fail 'install of verified fake assets'
}
bin="$home/bin/$name"
[ -x "$bin" ] || fail 'installed executable missing'
case "$(ls -l "$bin")" in -rwxr-xr-x*) ;; *) fail "unexpected mode: $(ls -l "$bin")" ;; esac
"$bin" | grep -q 0.0.0-fake || fail 'installed executable output'
for file in THIRD_PARTY_NOTICES.txt LICENSE NOTICE; do
  cmp -s "$home/.local/share/$name/$file" "$fake/stage/$file" || fail "$file not installed"
done
grep -q "export PATH=\"$home/bin:\$PATH\"" "$temp/out" || fail 'missing PATH guidance'
grep -q "$name init" "$temp/out" || fail 'missing next step'
before=$(sha256 "$bin")

# v0.1.0 tarballs hold only the executable and the notices; they still install.
old="$temp/old"
mkdir -p "$old"
for platform in $platforms; do
  tar -C "$fake/stage" -czf "$old/$name-$platform.tar.gz" "$name" THIRD_PARTY_NOTICES.txt
done
(cd "$old" && for f in ./*.tar.gz; do printf '%s  %s\n' "$(sha256 "$f")" "${f#./}"; done >SHA256SUMS)
# Downgrading to such a release removes the LICENSE and NOTICE of the newer one.
install "$temp/old-home" "$fake" || fail 'install before downgrade'
[ -s "$temp/old-home/.local/share/$name/LICENSE" ] || fail 'LICENSE before downgrade'
install "$temp/old-home" "$old" || {
  cat "$temp/out" >&2
  fail 'install of a release without LICENSE and NOTICE'
}
[ -s "$temp/old-home/.local/share/$name/THIRD_PARTY_NOTICES.txt" ] || fail 'old release notices'
for file in LICENSE NOTICE; do
  [ ! -e "$temp/old-home/.local/share/$name/$file" ] || fail "stale $file kept after downgrade"
done

# A download URL wins over IGLO_MEMORY_VERSION, and the banner says where from.
install "$home" "$fake" IGLO_MEMORY_VERSION=0.0.0 || fail 'reinstall'
grep -q "ignoring IGLO_MEMORY_VERSION=0.0.0" "$temp/out" || fail 'ignored version not reported'
grep -q "(file://$fake)" "$temp/out" || fail 'download URL not shown'

# GitHub release paths, served offline by a fake curl that only knows these URLs.
shim="$temp/shim"
mkdir -p "$shim"
cat >"$shim/curl" <<'SHIM'
#!/bin/sh
out='' url=''
while [ $# -gt 0 ]; do
  case "$1" in
    --output) out=$2 && shift ;;
    --proto | --retry | --write-out) shift ;;
    -*) ;;
    *) url=$1 ;;
  esac
  shift
done
printf '%s\n' "$url" >>"$FAKE_LOG"
releases=https://github.com/iglo-tech/iglo.memory/releases
case "$url" in
  "$releases/latest") printf '%s' "$releases${FAKE_LATEST:+/tag/$FAKE_LATEST}" ;;
  "$releases/download/$FAKE_TAG/"*) cp "$FAKE_RELEASE/${url##*/}" "$out" || exit 22 ;;
  *) echo "curl: (22) unexpected URL $url" >&2 && exit 22 ;;
esac
SHIM
chmod 755 "$shim/curl"
github() {
  target_home=$1
  shift
  : >"$temp/curl.log"
  install "$target_home" "$fake" IGLO_MEMORY_DOWNLOAD_URL= PATH="$shim:/usr/bin:/bin:/usr/sbin:/sbin" \
    FAKE_LOG="$temp/curl.log" FAKE_RELEASE="$fake" "$@"
}
# An explicit bare version gains its v prefix and is downloaded without resolution.
github "$home" FAKE_TAG=v0.0.0 IGLO_MEMORY_VERSION=0.0.0 || {
  cat "$temp/out" >&2
  fail 'install of an explicit release version'
}
grep -q '(v0.0.0)' "$temp/out" || fail 'version normalization'
if grep -q /latest "$temp/curl.log"; then fail 'explicit version resolved latest'; fi
# The default resolves the latest tag once, then fetches both files from that tag.
github "$home" FAKE_TAG=v0.0.0 FAKE_LATEST=v0.0.0 || {
  cat "$temp/out" >&2
  fail 'install of the latest release'
}
grep -q '(v0.0.0)' "$temp/out" || fail 'resolved version not shown'
[ "$(grep -c /latest "$temp/curl.log")" -eq 1 ] || fail 'latest not resolved exactly once'
[ "$(grep -c /download/v0.0.0/ "$temp/curl.log")" -eq 2 ] || fail 'assets not fetched from the resolved tag'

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
for platform in $platforms; do
  tar -C "$tampered/stage" -czf "$tampered/$name-$platform.tar.gz" "$name" LICENSE NOTICE THIRD_PARTY_NOTICES.txt
done
refuse 'tampered tarball' 'checksum mismatch' "$tampered"
refuse 'unpublished latest release' 'no published release' "$fake" IGLO_MEMORY_DOWNLOAD_URL= \
  PATH="$shim:/usr/bin:/bin:/usr/sbin:/sbin" FAKE_LOG="$temp/curl.log" FAKE_TAG=v0.0.0
refuse 'malformed latest tag' 'invalid latest release tag' "$fake" IGLO_MEMORY_DOWNLOAD_URL= \
  PATH="$shim:/usr/bin:/bin:/usr/sbin:/sbin" FAKE_LOG="$temp/curl.log" FAKE_LATEST='v1;rm'
missing="$temp/missing"
cp -R "$fake" "$missing"
: >"$missing/SHA256SUMS"
refuse 'tarball without checksum entry' 'no entry' "$missing"
rm "$fake/SHA256SUMS"
refuse 'release without SHA256SUMS' 'download failed|cannot read' "$fake"
refuse 'invalid version' 'invalid IGLO_MEMORY_VERSION' "$fake" IGLO_MEMORY_VERSION='v1;rm'
refuse 'insecure URL' 'https:// or file://' "$fake" IGLO_MEMORY_DOWNLOAD_URL=http://example.invalid
# Only linux-x64 and darwin-arm64 are released; other platforms get a clear refusal
# before any download. A fake uname reports the platform.
mkdir -p "$temp/uname"
cat >"$temp/uname/uname" <<'SHIM'
#!/bin/sh
case "$1" in
  -s) printf '%s\n' "$FAKE_OS" ;;
  -m) printf '%s\n' "$FAKE_MACHINE" ;;
  *) exit 1 ;;
esac
SHIM
chmod 755 "$temp/uname/uname"
# A logging curl proves the refusal comes before any download; a sysctl reporting no
# Rosetta translation keeps the Intel Mac case independent of the real terminal.
cat >"$temp/uname/curl" <<'SHIM'
#!/bin/sh
printf '%s\n' "$*" >>"$FAKE_LOG"
exit 22
SHIM
printf '#!/bin/sh\necho 0\n' >"$temp/uname/sysctl"
chmod 755 "$temp/uname/curl" "$temp/uname/sysctl"
: >"$temp/unsupported-curl.log"
unsupported() {
  refuse "$1 $2" "no release build for $3.*linux-x64 \\(glibc\\) and darwin-arm64 \\(Apple silicon\\)" "$fake" \
    PATH="$temp/uname:/usr/bin:/bin:/usr/sbin:/sbin" FAKE_OS="$1" FAKE_MACHINE="$2" \
    FAKE_LOG="$temp/unsupported-curl.log"
}
unsupported Darwin x86_64 'darwin-x64 \(Intel Mac\)'
unsupported Linux aarch64 linux-arm64
unsupported Linux arm64 linux-arm64
unsupported Linux armv7l 'Linux armv7l'
unsupported FreeBSD amd64 'FreeBSD amd64'
[ ! -s "$temp/unsupported-curl.log" ] || fail 'unsupported platform downloaded before refusing'
printf '{"installer":"PASS","verifiedInstall":"PASS","latestTag":"PASS","tamperedRefused":"PASS","missingChecksumRefused":"PASS","unsupportedPlatformRefused":"PASS"}\n'

[ $# -gt 0 ] || exit 0

# Real release assets: install them, then smoke-test the installed executable.
assets=$(CDPATH='' cd -- "$1" && pwd)
home="$temp/real"
install "$home" "$assets" || {
  cat "$temp/out" >&2
  fail 'install of release assets'
}
bin="$home/bin/$name"
# The license, the attribution notice and the release's notices asset are installed too.
for file in LICENSE NOTICE; do
  cmp -s "$home/.local/share/$name/$file" "$root/$file" || fail "installed $file differs from $file"
done
cmp -s "$home/.local/share/$name/THIRD_PARTY_NOTICES.txt" "$assets/THIRD_PARTY_NOTICES.txt" ||
  fail 'installed notices differ from the THIRD_PARTY_NOTICES.txt release asset'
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

# Exercise the compiled tokenizer and index builder without any provider calls.
mkdir -p "$repo/.agent/knowledge"
printf '# Offline fixture\n\nOne synthetic note.\n' >"$repo/.agent/knowledge/fixture.md"
run OPENROUTER_API_KEY= IGLO_MEMORY_CACHE=off "$bin" status | grep -q '"documents":1,"chunks":1' ||
  fail 'index a local note'
printf '%s\n' '{"installedSmoke":"PASS","commands":["--version","init","prepare","search","status","gc"]}'
