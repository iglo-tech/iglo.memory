#!/bin/sh
# Runs every step of .github/workflows/check.yml locally, in the same order.
# Run this before any push (AGENTS.md, "CI"). Keep it in sync with check.yml.
set -eu
cd "$(dirname "$0")/.."
step() { printf '\n== %s\n' "$1"; }
step 'Install pinned dependencies and Node-API headers'
npx --yes bun@1.4.2 install --frozen-lockfile
step 'Lint, format, test and typecheck'
sh scripts/check.sh
step 'Build standalone executable'
sh scripts/build.sh
step 'Verify CLI, terminal and clean-machine behavior'
npx --yes bun@1.4.2 --no-env-file --no-install --config=/dev/null scripts/qa-cli.ts
python3 scripts/qa-terminal.py
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  python3 scripts/qa-clean.py
else
  echo 'SKIPPED qa-clean.py: Docker is not available. CI will run it; say so in the PR.' >&2
fi
step 'Package executable with its permissions'
sh scripts/package.sh dist/release
step 'Install from the package and smoke-test it'
sh scripts/qa-install.sh dist/release
printf '\nAll check.yml steps passed locally.\n'
