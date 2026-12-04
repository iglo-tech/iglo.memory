#!/bin/sh
# Install the iglo.memory executable from a GitHub Release.
#
#   curl -fsSL https://raw.githubusercontent.com/iglo-tech/iglo.memory/main/install.sh | sh
#
# Environment overrides:
#   IGLO_MEMORY_VERSION       release tag to install, e.g. v0.1.0 (default: latest)
#   IGLO_MEMORY_INSTALL_DIR   executable directory (default: ~/.local/bin)
#   IGLO_MEMORY_DOWNLOAD_URL  directory holding the release assets and SHA256SUMS,
#                             https:// or file:// (for testing local builds); when
#                             set, IGLO_MEMORY_VERSION is ignored
#
# Downloads need curl; wget is not used because it may follow a redirect from
# https to http, and some builds do not verify TLS certificates.
# The tarball is installed only after its SHA-256 matches the SHA256SUMS entry.
set -eu

name=iglo.memory
repository=iglo-tech/iglo.memory

fail() {
  printf '%s install: %s\n' "$name" "$*" >&2
  exit 1
}

# unsupported PLATFORM_DESCRIPTION
unsupported() {
  fail "no release build for $1. Releases exist only for linux-x64 (glibc) and darwin-arm64 (Apple silicon); build from source on other platforms: https://github.com/$repository/blob/main/CONTRIBUTING.md#build"
}

detect_platform() {
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) unsupported "$(uname -s) $(uname -m)" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) unsupported "$(uname -s) $(uname -m)" ;;
  esac
  # A shell translated by Rosetta reports x86_64 on Apple silicon; prefer the native build.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] &&
    [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
    arch=arm64
  fi
  case "$os-$arch" in
    linux-x64 | darwin-arm64) ;;
    darwin-x64) unsupported "$os-$arch (Intel Mac)" ;;
    *) unsupported "$os-$arch" ;;
  esac
  if [ "$os" = linux ] && (ldd --version 2>&1 || true) | grep -qi musl; then
    fail 'musl-based Linux (such as Alpine) is not supported; the Linux builds need glibc.'
  fi
}

require_curl() {
  command -v curl >/dev/null 2>&1 || fail 'curl is required to download releases over https.'
}

# fetch URL DESTINATION
fetch() {
  case "$1" in
    https://*) ;;
    file://*)
      if ! command -v curl >/dev/null 2>&1; then
        cp -- "${1#file://}" "$2" || fail "cannot read $1"
        return
      fi
      ;;
    *) fail "download URL must use https:// or file://: $1" ;;
  esac
  require_curl
  curl --proto '=https,file' --tlsv1.2 --fail --silent --show-error --location \
    --retry 3 --output "$2" "$1" || fail "download failed: $1"
}

# Print the tag that github.com/<repository>/releases/latest redirects to.
latest_tag() {
  require_curl
  latest="https://github.com/$repository/releases/latest"
  resolved=$(curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location \
    --retry 3 --head --output /dev/null --write-out '%{url_effective}' "$latest") ||
    fail "cannot resolve the latest release from $latest; set IGLO_MEMORY_VERSION."
  case "$resolved" in
    "https://github.com/$repository/releases/tag/"?*) printf '%s\n' "${resolved##*/}" ;;
    *) fail "no published release found at $latest (resolved to $resolved); set IGLO_MEMORY_VERSION." ;;
  esac
}

# check_version TAG SOURCE
check_version() {
  case "$1" in
    v*) ;;
    *) fail "invalid $2: $1" ;;
  esac
  case "$1" in
    *[!A-Za-z0-9._-]*) fail "invalid $2: $1" ;;
  esac
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    fail 'sha256sum or shasum is required to verify the download.'
  fi
}

main() {
  detect_platform
  asset="$name-$os-$arch.tar.gz"

  version=${IGLO_MEMORY_VERSION:-latest}
  if [ "$version" != latest ]; then
    case "$version" in
      v*) ;;
      *) version="v$version" ;;
    esac
    check_version "$version" IGLO_MEMORY_VERSION
  fi
  if [ -n "${IGLO_MEMORY_DOWNLOAD_URL:-}" ]; then
    base=${IGLO_MEMORY_DOWNLOAD_URL%/}
    from=$base
    if [ -n "${IGLO_MEMORY_VERSION:-}" ]; then
      printf 'IGLO_MEMORY_DOWNLOAD_URL is set; ignoring IGLO_MEMORY_VERSION=%s\n' "$IGLO_MEMORY_VERSION"
    fi
  else
    if [ "$version" = latest ]; then
      # One resolution, so the tarball and SHA256SUMS come from the same release.
      version=$(latest_tag) || exit 1
      check_version "$version" 'latest release tag'
    fi
    base="https://github.com/$repository/releases/download/$version"
    from=$version
  fi

  if [ -n "${IGLO_MEMORY_INSTALL_DIR:-}" ]; then
    install_dir=$IGLO_MEMORY_INSTALL_DIR
  else
    [ -n "${HOME:-}" ] || fail 'HOME is not set; set IGLO_MEMORY_INSTALL_DIR.'
    install_dir="$HOME/.local/bin"
  fi
  target="$install_dir/$name"
  [ ! -d "$target" ] || fail "$target is a directory."

  temp=$(mktemp -d "${TMPDIR:-/tmp}/$name-install.XXXXXX") || fail 'cannot create a temporary directory.'
  staged=''
  trap 'rm -rf "$temp"; if [ -n "$staged" ]; then rm -f "$staged"; fi' EXIT
  trap 'exit 1' HUP INT TERM

  printf 'Downloading %s (%s)\n' "$asset" "$from"
  fetch "$base/$asset" "$temp/$asset"
  fetch "$base/SHA256SUMS" "$temp/SHA256SUMS"

  expected=$(awk -v file="$asset" '$2 == file || $2 == "*" file { print $1 }' "$temp/SHA256SUMS")
  case "$expected" in
    '') fail "SHA256SUMS has no entry for $asset; refusing to install." ;;
    *[!0-9a-f]*) fail "SHA256SUMS entry for $asset is malformed; refusing to install." ;;
  esac
  [ "${#expected}" -eq 64 ] || fail "SHA256SUMS entry for $asset is malformed; refusing to install."
  actual=$(sha256 "$temp/$asset")
  [ "$actual" = "$expected" ] || fail "checksum mismatch for $asset; refusing to install."
  printf 'Verified SHA-256 %s\n' "$actual"

  mkdir "$temp/extract"
  tar -xzf "$temp/$asset" -C "$temp/extract" "$name" THIRD_PARTY_NOTICES.txt ||
    fail "$asset does not contain the expected files."
  for file in "$name" THIRD_PARTY_NOTICES.txt; do
    if [ ! -f "$temp/extract/$file" ] || [ -L "$temp/extract/$file" ]; then
      fail "$asset contains an unexpected $file."
    fi
  done

  mkdir -p "$install_dir" || fail "cannot create $install_dir."
  staged=$(mktemp "$install_dir/.$name.XXXXXX") || fail "cannot write to $install_dir."
  cp "$temp/extract/$name" "$staged"
  chmod 755 "$staged"
  "$staged" --version >/dev/null 2>&1 ||
    fail "the downloaded executable does not run on this system, or $install_dir does not allow executables (noexec); nothing was installed."
  mv -f "$staged" "$target"
  staged=''

  data_dir="${XDG_DATA_HOME:-${HOME:-}/.local/share}/$name"
  if [ -n "${XDG_DATA_HOME:-}${HOME:-}" ] && mkdir -p "$data_dir" 2>/dev/null &&
    cp "$temp/extract/THIRD_PARTY_NOTICES.txt" "$data_dir/THIRD_PARTY_NOTICES.txt" 2>/dev/null; then
    notices="$data_dir/THIRD_PARTY_NOTICES.txt"
    # Install LICENSE and NOTICE too. The v0.1.0 tarballs do not contain them; then remove
    # copies left by a newer release, so the files always match the installed executable.
    for file in LICENSE NOTICE; do
      if tar -xzf "$temp/$asset" -C "$temp/extract" "$file" 2>/dev/null &&
        [ -f "$temp/extract/$file" ] && [ ! -L "$temp/extract/$file" ]; then
        cp "$temp/extract/$file" "$data_dir/$file" 2>/dev/null || true
      else
        rm -f "$data_dir/$file"
      fi
    done
  else
    notices="the release tarball $asset"
  fi

  printf 'Installed %s\n' "$target"
  printf 'Third-party notices: %s\n' "$notices"
  case ":${PATH:-}:" in
    *":$install_dir:"*)
      found=$(command -v "$name" 2>/dev/null || true)
      if [ -n "$found" ] && [ "$found" != "$target" ]; then
        printf '\nWarning: %s appears earlier on PATH and shadows the new install.\n' "$found"
      fi
      ;;
    *)
      printf '\n%s is not on your PATH. Add this line to your shell profile:\n' "$install_dir"
      # shellcheck disable=SC2016 # $PATH is meant literally in the printed line.
      printf '  export PATH="%s:$PATH"\n' "$install_dir"
      ;;
  esac
  printf '\nNext, inside a Git repository, run:\n  %s init\n' "$name"
}

main "$@"
