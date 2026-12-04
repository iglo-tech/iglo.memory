#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
# A private directory: BSD mktemp replaces only trailing Xs, and bun reads
# --config as TOML only with a .toml suffix.
config_dir=$(mktemp -d "${TMPDIR:-/tmp}/iglo-bun-config.XXXXXX")
config=$config_dir/bunfig.toml
: >"$config"
trap 'rm -rf "$config_dir"' EXIT HUP INT TERM
cd "$root"
# `bun build --compile` embeds the Bun that runs it. IGLO_MEMORY_BUN selects another Bun
# executable, for example one relinked against a modified JavaScriptCore.
run_bun() {
  if [ -n "${IGLO_MEMORY_BUN:-}" ]; then "$IGLO_MEMORY_BUN" "$@"; else npx --yes bun@1.4.2 "$@"; fi
}
run_bun --no-env-file --no-install --config="$config" scripts/tokenizer-assets.ts
sh scripts/native.sh
run_bun --no-env-file --no-install --config="$config" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig src/cli.ts --outfile dist/iglo.memory
run_bun --no-env-file --no-install --config="$config" scripts/third-party-notices.ts
