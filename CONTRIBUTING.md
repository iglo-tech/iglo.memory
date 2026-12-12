# Contributing

This guide covers building, checking and testing iglo.memory from source. To
use the tool, see the [README](README.md). Project conventions (Bun APIs, `@/`
imports, where docs and run logs go) are in [AGENTS.md](AGENTS.md); the reasons
behind them are in [design decisions](docs/decisions.md).

Contributions are accepted under the project's [MIT License](LICENSE).

## Set up and check

```sh
npx --yes bun@1.4.2 install --frozen-lockfile
scripts/verify --changed   # while iterating
scripts/verify             # before every push: the full CI gate
```

`scripts/verify` is the one verification entrypoint, and CI runs the same
command. `--full` (the default) runs every step of the **Check and build**
workflow through `scripts/ci-local.sh`: install, `scripts/check.sh`, build,
CLI/terminal/clean-machine QA, packaging and the install smoke test.
`qa-clean.py` needs Docker; without it the local run says SKIPPED and CI
still runs it. `--changed` runs lint, format check, only the test files
affected by changes since the merge base with `origin/main` (committed or
not), then typecheck. `--help` prints usage.

`check.sh` builds the native lock binding, runs lint, formatting checks, tests
and strict typechecking. Tests run in parallel, one worker per CPU core; files
whose first line is `// check.sh: serial` (wall-clock budgets, short timer
races) run alone afterwards. A parallel test file with a line that looks
timing-sensitive fails the check with the file and line; mark the file
serial, or end the line with `// check.sh: parallel-ok <reason>`. On Linux,
test temp files go to a private directory in `/dev/shm` when it is writable;
builds and packages never do. For faster feedback while editing:

```sh
bun run lint
bun run format:check
bun run format        # writes formatting changes
```

Before direct `bun test` or other source development, run `bun run tokenizers`
once (see [pinned build inputs](#pinned-build-inputs)).

## Build

```sh
sh scripts/build.sh
```

This writes the standalone executable `dist/iglo.memory` and
`dist/THIRD_PARTY_NOTICES.txt`. Run the executable from inside the worktree you
want to index. Distribute it with the generated notices; see the
[license record](docs/third-party.md). Builds also need Git and the pinned
notice-archive commit available.

The native build needs a C compiler. These are build-time requirements only.
`scripts/native.sh` compiles the lock binding against the Node-API headers from
the pinned `node-api-headers` dev dependency, installed by `bun install`; set
`NODE_INCLUDE_DIR` to use other headers.

The executable embeds Bun and the small OS-lock binding. It does not need Bun,
Node.js, npm, Git or a lock executable at runtime, but it does need the target
OS C runtime (glibc on Linux). Platform support is recorded in
[design decisions](docs/decisions.md#ranking-binary-loading-and-runtime-scope).

### Pinned build inputs

Build and check scripts fetch pinned, hash-checked inputs into ignored local
caches. The tokenizer JSON goes to `assets/tokenizers/`: the first run
downloads about 11.43 MB from Hugging Face, and later runs verify the cache and
work offline. The standalone executable embeds this data and never downloads a
tokenizer at runtime. Provenance and hashes are in
[provider contracts](docs/retrieval-contracts.md#asset-provenance). The
third-party notice inputs are cached in `.cache/`; see the
[license record](docs/third-party.md). Downloads are hash-checked before use.
Keep both caches for offline builds.

### CI and releases

The **Check and build Linux executable** workflow runs on pull requests and
pushes to `main`. It restores its download caches and runs `scripts/verify
--full`: it checks, builds, runs the QA harnesses, packages the executable and
installs it with `scripts/qa-install.sh`. The run attaches
`iglo.memory-linux-x64.tar.gz` (executable, license and notices) as an artifact for 14
days; rerunning the build creates a fresh download. A pull request that changes only
Markdown at the root or under `docs/` (other than the Markdown tests read) runs only
the format check and attaches no artifact; pushes to `main` always run everything.

The **Release executables** workflow builds and verifies linux-x64 and
darwin-arm64, each on a native runner, then writes one `SHA256SUMS`. A `v<version>` tag on `main` publishes a GitHub Release with
build provenance attestations. If any platform fails, nothing is published.
[Releasing](docs/releasing.md) describes each job, how to cut a release and how
to verify one.

To try the installer against a local build:

```sh
sh scripts/build.sh && sh scripts/package.sh dist/release
sh scripts/qa-install.sh dist/release
```

## Running from source

For source development, use the absolute path to `scripts/run.sh` from inside
the repository you want to index:

```sh
sh /absolute/path/to/iglo.memory/scripts/run.sh init
```

The supported launcher and the compiled build disable repository dotenv and Bun
preload loading. Do not use bare `bun src/cli.ts` from an untrusted repository.

## QA

```sh
sh scripts/build.sh
python3 scripts/qa-terminal.py
python3 scripts/qa-clean.py
npx --yes bun@1.4.2 --no-env-file --no-install --config=/dev/null scripts/qa-cli.ts
sh scripts/package.sh dist/release && sh scripts/qa-install.sh dist/release
```

`qa-clean.py` needs Docker, so it runs on Linux only.

Tests and QA harnesses use disposable repositories, homes and dummy
credentials, and make no paid API calls. See
[reproducing verification](docs/verification.md) for what each harness covers,
plus clean-machine, benchmark and live-provider checks.

## Documentation

- The [README](README.md) is the product page for a developer seeing the
  project for the first time: benefits, an honest comparison, the quick start,
  short configuration. Keep it short and free of internals (field-by-field
  output, error tables, upgrade steps): those go in
  [how it works](docs/how-it-works.md), [troubleshooting](docs/troubleshooting.md)
  and [installing](docs/installing.md).
- [How it works](docs/how-it-works.md) holds the detailed behavior reference.
- Durable decisions go in [design decisions](docs/decisions.md); retrieval
  details in the [retrieval design](docs/retrieval-v2-design.md) and
  [provider contracts](docs/retrieval-contracts.md).
- Candidate future work is in the [roadmap](docs/roadmap.md).
- Keep run logs and task state outside tracked files; do not commit `.ai/work`.
