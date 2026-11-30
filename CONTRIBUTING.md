# Contributing

This guide covers building, checking and testing iglo.memory from source. To
use the tool, see the [README](README.md). Project conventions (Bun APIs, `@/`
imports, where docs and run logs go) are in [AGENTS.md](AGENTS.md); the reasons
behind them are in [design decisions](docs/decisions.md).

## Set up and check

```sh
npx --yes bun@1.4.2 install --frozen-lockfile
sh scripts/check.sh
```

`check.sh` builds the native lock binding, runs lint, formatting checks, tests
and strict typechecking. For faster feedback while editing:

```sh
bun run lint
bun run format:check
bun run format        # writes formatting changes
```

Before direct `bun test` or other source development, run `bun run tokenizers`
once (see [tokenizer data](#tokenizer-data)).

## Build

```sh
sh scripts/build.sh
```

This writes the standalone executable `dist/iglo.memory` and
`dist/THIRD_PARTY_NOTICES.txt`. Run the executable from inside the worktree you
want to index. Distribute it with the generated notices; see the
[license record](docs/third-party.md). Builds also need Git and the pinned
notice-archive commit available.

The native build needs a C compiler and Node-API headers. These are build-time
requirements only. On Linux the default header location is `/usr/include/node`;
set `NODE_INCLUDE_DIR` if your headers are elsewhere.

The executable embeds Bun and the small OS-lock binding. It does not need Bun,
Node.js, npm, Git or a lock executable at runtime, but it does need the target
OS C runtime. Platform support is recorded in
[design decisions](docs/decisions.md#ranking-binary-loading-and-runtime-scope).

### Tokenizer data

Build and check scripts prepare the pinned tokenizer JSON in an ignored local
cache. The first run downloads about 11.43 MB of tokenizer data from Hugging
Face; later runs verify the cache and work offline. Downloads are hash-checked
before publication. The standalone executable embeds this data and never
downloads a tokenizer at runtime. Keep the generated cache for offline builds.
Provenance and hashes are in [provider contracts](docs/retrieval-contracts.md#asset-provenance).

### CI builds

The **Check and build Linux executable** GitHub Actions run attaches
`iglo.memory-linux-x64.tar.gz`, containing the single executable with its
executable permission preserved. Download it from the run's Artifacts section,
then:

```sh
tar -xzf iglo.memory-linux-x64.tar.gz
./iglo.memory init
```

PR artifacts expire after 14 days; rerunning the build creates a fresh download.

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
```

Tests and QA harnesses use disposable repositories, homes and dummy
credentials, and make no paid API calls. See
[reproducing verification](docs/verification.md) for what each harness covers,
plus clean-machine, benchmark and live-provider checks.

## Documentation

- The [README](README.md) is for end users: keep it short and free of
  internals.
- [How it works](docs/how-it-works.md) holds the detailed behavior reference.
- Durable decisions go in [design decisions](docs/decisions.md); retrieval
  details in the [retrieval design](docs/retrieval-v2-design.md) and
  [provider contracts](docs/retrieval-contracts.md).
- Candidate future work is in the [roadmap](docs/roadmap.md).
- Keep run logs and task state outside tracked files; do not commit `.ai/work`.
