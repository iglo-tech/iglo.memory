# Reproducing verification

Run from the repository root on Linux or macOS (x64 or arm64). Build
prerequisites and the pinned Bun version are in
[CONTRIBUTING](../CONTRIBUTING.md#build). The per-platform release matrix is
described in [releasing](releasing.md).

## Tests and command flows

```sh
sh scripts/check.sh
sh scripts/build.sh
python3 scripts/qa-terminal.py
python3 scripts/qa-clean.py
npx --yes bun@1.4.2 --no-env-file --no-install --config=/dev/null scripts/qa-cli.ts
```

`check.sh` builds the native binding, runs the tests and checks TypeScript.
It also enforces oxlint and oxfmt. For faster feedback while editing:

```sh
bun run lint
bun run format:check
bun run format
```

The last command writes formatting changes. Dependencies are pinned in
`package.json` and `bun.lock`; CI uses the same checks. Typechecking includes
source, tests and TypeScript scripts. Root imports use `@/` through
`tsconfig.json`; lint rejects relative imports, re-exports and literal dynamic
imports. A regression test exercises those failures through the real linter.

The tests cover credentials, parsing, API response validation/failures,
incremental publication, ranking, data integrity and concurrent worktrees.
The terminal harness checks hidden input, cancellation, reset and shared-key
reuse. The controlled CLI harness checks the command sequence and failed-refresh
preservation without paid API calls.

`qa-clean.py` requires Docker and access to pull its pinned Debian image. It runs
the binary without network, language runtimes, Git or a separately mounted addon.
To test a downloaded build, extract its archive and pass the executable's path:

```sh
python3 scripts/qa-clean.py /absolute/path/to/iglo.memory
```

The [CI workflow](../.github/workflows/check.yml) runs tests, builds, terminal and
clean-container checks, then packages the executable with its permissions.
Fixtures use disposable repositories/homes and dummy credentials.

`qa-clean.py` is Linux-only because it needs Docker; the other harnesses also
run on macOS. The [release workflow](../.github/workflows/release.yml) runs all
of them on every release platform. To test the installer and a packaged build:

```sh
sh scripts/package.sh dist/release
sh scripts/qa-install.sh dist/release
```

`qa-install.sh` checks a verified install, a reinstall, and refusals for a
tampered tarball, a missing checksum entry, a missing `SHA256SUMS`, an invalid
version and a non-HTTPS URL. Each refusal must leave the existing install
untouched. With a release directory, it then installs the real tarball and runs
`--version`, `init`, `prepare`, `search`, `status` and `gc` in a fixture
repository. `EXPECT_VERSION` makes it also require that `--version` reports that
version.

## Search performance

Build a separate benchmark executable with controlled embedding, expansion and
rerank responses. This fixture is never included in the product build:

```sh
sh scripts/native.sh
npx --yes bun@1.4.2 --no-env-file --no-install --config=/dev/null build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig scripts/benchmark-cli.ts --outfile dist/benchmark-cli
npx --yes bun@1.4.2 --no-env-file --no-install --config=/dev/null scripts/benchmark.ts 4096 100
IGLO_BENCH_CLI=1 npx --yes bun@1.4.2 --no-env-file --no-install --config=/dev/null scripts/benchmark.ts 4096 100
IGLO_BENCH_CLI=1 IGLO_BENCH_COLD=1 npx --yes bun@1.4.2 --no-env-file --no-install --config=/dev/null scripts/benchmark.ts 4096 20
```

The arguments are the vector dimensions (default 4096, the Qwen default) and
the sample count. Each invocation creates 10,000 chunks in a fixture under
`$TMPDIR` (the system temporary directory if unset), reports hardware/runtime
and raw timings, and removes the fixture. At 4096 dimensions the vectors take
about 164 MB. Cold runs require Python3 and request cache eviction with
fsync/POSIX_FADV_DONTNEED; they do not prove physical disk caches are empty.

With `IGLO_BENCH_CLI=1`, the script runs the compiled production CLI with
controlled fetch responses for embedding, expansion and rerank. Timing includes
process startup, request/response serialization and
discovery/config/load/validate/fusion/output; remote wait is zero. Without it,
the script calls `search()` in-process with stubbed embedding, expansion and
rerank. That covers local
discovery/config/lock/load/validate/fusion/excerpt/serialization and excludes
process startup and HTTP transport.

On 2026-12-03, on an AMD Ryzen 5 5600 (6 cores, 12 threads, 32 GB RAM, NVMe
SSD), Linux 7.0.0, Bun 1.4.2, at 4096 dimensions, with other work running (load
average 5.6–7.4):

| Path               | Samples |  Median |     p95 |     Max |
| ------------------ | ------: | ------: | ------: | ------: |
| In-process, warm   |     100 |  708 ms |  855 ms |  998 ms |
| Compiled CLI, warm |     100 | 1420 ms | 1853 ms | 2170 ms |
| Compiled CLI, cold |      20 | 1846 ms | 2270 ms | 2329 ms |

PRD §16 requires: "vector search must complete in under one second excluding
query embedding latency". The in-process maximum was 998 ms. The compiled CLI
number is a stricter end-to-end measure, because it adds process startup and
the rest of the command; it was over one second on that run.
`dist/benchmark-cli --version` alone took about 360 ms. A 20-sample CLI control
at 1,536 dimensions had a median of 1073 ms on the same machine.

The earlier published maxima, 524 ms at 1,536 dimensions and 629 ms at 3,072,
were measured on 2026-09-05, before query expansion and reranking were added.
These are observations from one runner, not guarantees for every machine or
model. Use freshly reported hardware and timings when evaluating a change.

## Live-provider acceptance

Mocked vectors verify contracts, not semantic relevance. When transport/model
behavior changes, use a disposable repository with a few non-sensitive Markdown
documents and a locally configured OpenRouter key. Live calls consume API credit.
Prepare once, repeat unchanged preparation to check zero new document embeddings,
and search with a paraphrase and an exact technical term. Check expected ranking,
then make source Markdown unreadable and confirm snapshot-only search still works.
Check status/GC and preservation of source, snapshot and credentials; remove the
fixture afterward. Do not print the key or submit private project material.

Keep execution logs and review rounds with the PR, CI artifacts or local run.
Commit regression tests and these reproduction instructions. Promote a result
into maintained documentation only when it explains a lasting decision.
