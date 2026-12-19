# Reproducing verification

Run from the repository root on Linux or macOS. Release builds are linux-x64
and darwin-arm64 only. Build
prerequisites and the pinned Bun version are in
[CONTRIBUTING](../CONTRIBUTING.md#build). The per-platform release matrix is
described in [releasing](releasing.md).

## Tests and command flows

```sh
scripts/verify
```

This runs every step of the CI workflow in order (see
[CONTRIBUTING](../CONTRIBUTING.md#set-up-and-check)); the individual steps are:

```sh
sh scripts/check.sh
sh scripts/build.sh
python3 scripts/qa-terminal.py
python3 scripts/qa-clean.py
npx --yes bun@1.5.0 --no-env-file --no-install --config=/dev/null scripts/qa-cli.ts
```

`check.sh` builds the native binding, runs the tests and checks TypeScript.
It also enforces oxlint and `bun fmt`. For faster feedback while editing:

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

The [CI workflow](../.github/workflows/check.yml) runs `scripts/verify --full`:
tests, builds, terminal and clean-container checks, then packages the executable
with its permissions. A pull request that changes only prose Markdown runs only
the format check (AGENTS.md, "CI").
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
npx --yes bun@1.5.0 --no-env-file --no-install --config=/dev/null build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig scripts/benchmark-cli.ts --outfile dist/benchmark-cli
npx --yes bun@1.5.0 --no-env-file --no-install --config=/dev/null scripts/benchmark.ts 4096 100
IGLO_BENCH_CLI=1 npx --yes bun@1.5.0 --no-env-file --no-install --config=/dev/null scripts/benchmark.ts 4096 100
IGLO_BENCH_CLI=1 IGLO_BENCH_COLD=1 npx --yes bun@1.5.0 --no-env-file --no-install --config=/dev/null scripts/benchmark.ts 4096 20
```

The arguments are the vector dimensions (default 4096, the Qwen default) and
the sample count. Each invocation writes a synthetic corpus shaped like notes
under `$TMPDIR` (the system temporary directory if unset): nested folders with
long Polish names, and documents of several sections with paragraphs, lists
and tables. The real `prepare` indexes it with deterministic stand-in vectors,
with no network. It then reports hardware/runtime, corpus and index size, raw
timings, p50/p95 and, for the CLI, peak RSS and the median of each stage
(`IGLO_MEMORY_TIMINGS`). The fixture is removed afterwards. At the default
10,000 passages it has about 19,000 items and 29,000 vectors, about 480 MB at
4096 dimensions. `IGLO_BENCH_INDEX_CACHE=<folder>` turns the derived index
cache on, in that throwaway folder (the CLI's paid-call cache goes there too);
the first sample is then a miss and the rest are hits. Cold runs require Python3 and request cache eviction with
fsync/POSIX_FADV_DONTNEED; they do not prove physical disk caches are empty.

Other settings:

- `IGLO_BENCH_PASSAGES`: the corpus size in passages (default 10000).
- `IGLO_BENCH_FIXTURE=DIR`: keep the prepared fixture in `DIR`, and reuse it
  on later runs.
- `IGLO_BENCH_BINARY`: another build of `benchmark-cli` to time, for example
  one built from `main` and run on a fixture that build prepared.
- `IGLO_BENCH_EMBEDDING_MS`, `IGLO_BENCH_RERANK_MS`: delay the controlled
  provider responses, to see how loading overlaps the embedding request.

`scripts/search-timings.ts` times real searches, with real provider calls, on
prepared repositories. Each arm is a compiled CLI and a repository; every
question runs on each arm in alternating order, with the paid-call cache off.
It prints each search's stages and a per-arm summary with the billed cost:

```sh
bun scripts/search-timings.ts questions.jsonl before=OLD_CLI@OLD_REPO after=dist/iglo.memory@NEW_REPO [--cold] [--limit N]
```

With `IGLO_BENCH_LEXICAL=N`, the script times `scoreLexical` alone on a
synthetic vocabulary of N terms (Polish letters, 4–13 characters), parsing the
index afresh for each sample as search does, with `IGLO_BENCH_UNMATCHED` query
words (default 1) that no vocabulary word or stem finds, so the trigram
fallback runs. It reports the samples and the peak RSS:

```sh
IGLO_BENCH_LEXICAL=80000 IGLO_BENCH_UNMATCHED=20 npx --yes bun@1.5.0 --no-env-file --no-install --config=/dev/null scripts/benchmark.ts 4096 7
```

With `IGLO_BENCH_CLI=1`, the script runs the compiled production CLI with
controlled fetch responses for embedding, expansion and rerank. Timing includes
process startup, request/response serialization and
discovery/config/load/validate/fusion/output; remote wait is zero. Without it,
the script calls `search()` in-process with stubbed embedding, expansion and
rerank. That covers local
discovery/config/lock/load/validate/fusion/excerpt/serialization and excludes
process startup and HTTP transport.

Measured on 2026-12-03 on an AMD Ryzen 5 5600 (6 cores, 12 threads, 32 GB RAM,
NVMe SSD) with Linux 7.0.0, Bun 1.4.2 and 4096 dimensions. "Before" is `8c23bd7`
and "after" is the U14 change. Each pair ran back to back, with other work on the
machine. The 1-minute load average for each pair is in the last column.

| Path               | Samples | Before: median / p95 / max | After: median / p95 / max | Load     |
| ------------------ | ------: | -------------------------- | ------------------------- | -------- |
| In-process, warm   |     100 | 619 / 660 / 691 ms         | 440 / 461 / 482 ms        | 3.2–3.8  |
| Compiled CLI, warm |     100 | 1183 / 1235 / 1334 ms      | 519 / 540 / 552 ms        | 3.1–3.7  |
| In-process, warm   |     100 | 721 / 858 / 1023 ms        | 558 / 703 / 983 ms        | 8.9–12.9 |
| Compiled CLI, warm |     100 | 1544 / 1866 / 2378 ms      | 645 / 885 / 1092 ms       | 8.9–13.1 |
| Compiled CLI, cold |      20 | 1786 / 1883 / 1922 ms      | 1445 / 1678 / 1726 ms     | 3.2–12.8 |

The cold pair ran while the load fell, after-run first, so the "after" run had
the higher load.

`dist/benchmark-cli --version` took a median of 350 ms before and 17 ms after
(20 interleaved runs, load 3.6–3.9). Before U14, the first U7 measurement had a
compiled CLI median of 1420 ms at load 5.6–7.4.

PRD §16 requires: "vector search must complete in under one second excluding
query embedding latency". The compiled CLI number is a stricter end-to-end
measure, because it adds process startup and the rest of the command. At low
load, every warm CLI sample is now under one second. Under load 9–13 the
maximum was 1092 ms. Cold runs are still over one second, because they read
10,000 vector files back from disk.

Where a warm compiled-CLI search spent its time, from stage timers on the same
fixture at load 3.8 (single runs, so ±10%):

| Stage                                                    | Before |  After |
| -------------------------------------------------------- | -----: | -----: |
| Process startup (evaluating the 5 MB tokenizer JSON)     | 350 ms |  17 ms |
| Snapshot read, `JSON.parse` and validation               | 180 ms | 172 ms |
| Vector load: 10,000 files, SHA-256 and finite checks     | 285 ms | 250 ms |
| Tokenizer construction for the query budget              | 140 ms |   0 ms |
| Vector and lexical candidates, with tie-break sorting    | 160 ms |  55 ms |
| Lock, rerank request, excerpts, serialization, transport | ~60 ms | ~30 ms |

U14 made five changes. None of them changes scores, ranking or the index format:

- The tokenizer vocabulary is imported as text and parsed only when needed.
- Token limits are first checked against an upper bound, the UTF-8 byte length
  of the NFC form plus one. Byte-level BPE cannot produce more tokens than
  bytes. The tokenizer loads only when the bound is over the limit.
- Tie-breaks compare strings in UTF-8 byte order without allocating `Buffer`s.
- Vectors are read into shared `Float32Array` blocks with one directory check.
  The finiteness and nonzero checks are part of the norm sum. Every vector is
  still verified with SHA-256.
- Cosine uses a typed copy of the query. It keeps one accumulator in index
  order.

What remains is mostly I/O and integrity checks on the current format: opening
and hashing 10,000 vector files, and parsing and validating a 21 MB snapshot.

The earlier published maxima, 524 ms at 1,536 dimensions and 629 ms at 3,072,
were measured on 2026-09-05, before query expansion and reranking were added.
These are observations from one runner, not guarantees for every machine or
model. Use freshly reported hardware and timings when evaluating a change.

### U16: overlap, earlier backup request, packed index

Measured on 2026-12-04 on the same machine, Bun 1.4.2, 4096 dimensions, with
the notes-shaped corpus above at its default size (1,461 documents, 10,003
passages, 18,986 items, 28,989 vectors). "Before" is `218478d` with the stage
timers added, on a schema-3 index; "after" is U16 on a schema-4 index of the
same corpus. Compiled benchmark CLI, 20 samples per row, controlled embedding
and rerank responses delayed by 750 and 350 ms
(`IGLO_BENCH_EMBEDDING_MS=750 IGLO_BENCH_RERANK_MS=350`):

| Mode           | Before p50 / p95 | After p50 / p95 | Peak RSS       |
| -------------- | ---------------- | --------------- | -------------- |
| Warm           | 3731 / 3767 ms   | 1360 / 1374 ms  | 2,221 → 974 MB |
| Cold (fadvise) | 6386 / 6664 ms   | 1547 / 1567 ms  | 2,205 → 958 MB |
| Warm, no delay | 2744 ms (p50)    | 1020 ms (p50)   |                |

The index fell from 695 to 481 MB on disk and the snapshot from 125 to 29 MB.
Stage medians are in the
[decision](decisions.md#faster-search-overlap-earlier-hedge-packed-index-2026-12-04).
On a private corpus of 877 vectors, live searches (`scripts/search-timings.ts`)
went from a p50 of 1773 to 1502 ms warm (30 questions) and from 1684 to
1346 ms cold (20 questions); both are now mostly provider time.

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
