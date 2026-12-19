#!/bin/sh
# Lint, format check, tests and strict typecheck. CI and scripts/verify run this.
#   sh scripts/check.sh                every test file
#   sh scripts/check.sh --changed=REF  only test files affected by changes since REF
set -eu
changed=
case "${1-}" in
  '') ;;
  --changed=?*) changed=${1#--changed=} ;;
  *)
    echo "usage: sh scripts/check.sh [--changed=REF]" >&2
    exit 2
    ;;
esac
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
# The traps come before any temp directory, so a hangup, Ctrl-C or kill at any
# point removes what exists: the signal traps exit, and exit runs cleanup.
config_dir=
test_tmp=
cleanup() {
  if [ -n "$config_dir" ]; then rm -rf "$config_dir"; fi
  if [ -n "$test_tmp" ]; then rm -rf "$test_tmp"; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# BSD mktemp replaces only trailing Xs, and bun reads --config as TOML only
# with a .toml suffix, so the config lives in a private directory.
config_dir=$(mktemp -d "${TMPDIR:-/tmp}/iglo-bun-config.XXXXXX")
config=$config_dir/bunfig.toml
: >"$config"
cd "$root"
npx --yes bun@1.5.0 --no-env-file --no-install --config="$config" scripts/tokenizer-assets.ts
sh scripts/native.sh
node_modules/.bin/oxlint --deny-warnings src test scripts
npx --yes bun@1.5.0 --no-env-file --no-install --config="$config" fmt --no-script --check .

# Test temp files go to a private RAM-disk directory on Linux when /dev/shm is
# writable with room to spare (peak use is a few MB, see docs/decisions.md,
# "Local verification"). Only test temp files: builds, binaries, packages and
# downloads never go there. Elsewhere, including macOS, TMPDIR is unchanged.
if [ "$(uname -s)" = Linux ] && [ -d /dev/shm ] && [ -w /dev/shm ] &&
  [ "$(df -Pk /dev/shm | awk 'NR == 2 { print $4 }')" -ge 524288 ] &&
  mkdir -m 700 "/dev/shm/iglo-memory-verify-$$" 2>/dev/null; then
  test_tmp=/dev/shm/iglo-memory-verify-$$
fi

# Test files with wall-clock budgets or timer races (deadlines of tens of ms,
# "parses in linear time", a sleep before an assertion) start with the line
# "// check.sh: serial". They run alone after the parallel pass, so other
# workers cannot starve them. Any other test file whose line matches the timing
# heuristic below fails the check, unless that line ends with
# "// check.sh: parallel-ok <reason>" (AGENTS.md, "Project conventions").
timing='performance\.now\(\) *\+ *[0-9]{1,4}([^0-9_]|$)'
timing="$timing|Bun\\.sleep\\( *[0-9]{1,4} *\\)"
# A delay is the last argument, after any callback with commas of its own:
# setTimeout(() => resolve(a, b), 50).
timing="$timing|setTimeout\\(.*, *[0-9]{1,4} *\\)"
timing="$timing|(elapsed[A-Za-z]*|now\\(\\) *- *[A-Za-z_.]+)\\)\\.toBeLessThan"
serial=
unmarked=0
for file in test/*.test.ts; do
  if [ "$(sed -n 1p "$file")" = '// check.sh: serial' ]; then
    serial="$serial $file"
  elif hits=$(grep -n -E "$timing" "$file" | grep -v '// check\.sh: parallel-ok [^ ]'); then
    printf '%s\n' "$hits" | sed "s|^|check.sh: $file:|" >&2
    unmarked=1
  fi
done
if [ "$unmarked" -ne 0 ]; then
  echo 'check.sh: the lines above look timing-sensitive in a parallel test file. Start the file with "// check.sh: serial", or end the line with "// check.sh: parallel-ok <reason>".' >&2
  exit 1
fi
run_tests() {
  # The equals form matters: --config PATH does not apply the intended isolation.
  # Slow runners exceed the 5 s default on real CLI process tests.
  if [ -n "$test_tmp" ]; then
    TMPDIR=$test_tmp npx --yes bun@1.5.0 --no-env-file --no-install --config="$config" test --timeout 30000 "$@"
  else
    npx --yes bun@1.5.0 --no-env-file --no-install --config="$config" test --timeout 30000 "$@"
  fi
}
set --
if [ -n "$changed" ]; then set -- "--changed=$changed" --pass-with-no-tests; fi
for file in $serial; do set -- "$@" "--path-ignore-patterns=$file"; done
# --parallel defaults to one worker per CPU core and implies --isolate.
run_tests --parallel "$@"
set --
if [ -n "$changed" ]; then set -- "--changed=$changed" --pass-with-no-tests; fi
for file in $serial; do set -- "$@" "./$file"; done
run_tests "$@"

npx --yes bun@1.5.0 --no-env-file --no-install --config="$config" check --no-script --project tsconfig.json
