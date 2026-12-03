#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
config=$(mktemp /tmp/iglo-bun-config-XXXXXX.toml)
trap 'rm -f "$config"' EXIT HUP INT TERM
cd "$root"
npx --yes bun@1.4.2 --no-env-file --no-install --config="$config" scripts/tokenizer-assets.ts
sh scripts/native.sh
node_modules/.bin/oxlint --deny-warnings src test scripts
node_modules/.bin/oxfmt --check .
# The equals form matters: --config PATH does not apply the intended isolation.
# Slow runners such as macos-15-intel exceed the 5 s default on real CLI process tests.
npx --yes bun@1.4.2 --no-env-file --no-install --config="$config" test --timeout 30000
npx --yes bun@1.4.2 --no-env-file --no-install --config="$config" node_modules/typescript/bin/tsc --project tsconfig.json
