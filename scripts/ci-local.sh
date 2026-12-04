#!/bin/sh
# Every verification step of the "Check and build" workflow, in order. The
# workflow runs this script (through scripts/verify --full) after restoring its
# caches, so local and CI runs are the same steps. Run scripts/verify before
# any push (AGENTS.md, "CI").
set -eu
CDPATH='' cd -- "$(dirname -- "$0")/.."
group=
# Close an open log group when a step fails, so its error shows ungrouped.
trap 'if [ -n "$group" ]; then echo "::endgroup::"; fi' EXIT
step() {
  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    if [ -n "$group" ]; then echo '::endgroup::'; fi
    echo "::group::$1"
    group=1
  else
    printf '\n== %s\n' "$1"
  fi
}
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
elif [ "${GITHUB_ACTIONS:-}" = true ]; then
  echo 'qa-clean.py needs Docker, which CI must provide.' >&2
  exit 1
else
  echo 'SKIPPED qa-clean.py: Docker is not available. CI will run it; say so in the PR.' >&2
fi
step 'Package executable with its permissions'
sh scripts/package.sh dist/release
step 'Install from the package and smoke-test it'
sh scripts/qa-install.sh dist/release
if [ -n "$group" ]; then echo '::endgroup::'; fi
group=
printf '\nAll check.yml steps passed.\n'
