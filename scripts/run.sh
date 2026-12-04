#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
# A private directory: BSD mktemp replaces only trailing Xs, and bun reads
# --config as TOML only with a .toml suffix.
config_dir=$(mktemp -d "${TMPDIR:-/tmp}/iglo-bun-config.XXXXXX")
config=$config_dir/bunfig.toml
: >"$config"
trap 'rm -rf "$config_dir"' EXIT HUP INT TERM
npx --yes bun@1.4.2 --no-env-file --no-install --config="$config" "$root/src/cli.ts" "$@"
