# Project conventions

- Use Bun for runtime APIs, package management, tests and TypeScript scripts.
  Prefer `Bun.file`, `Bun.write`, `Bun.spawn` and `Bun.CryptoHasher` where they
  provide the needed operation. Use global `crypto.randomUUID()` for UUIDs.
- Keep `node:fs` only where OS metadata, directories, file-descriptor flags,
  synchronous validated reads or atomic rename are required. Do not replace
  exclusive creation, no-follow checks or atomic publication with plain writes.
  `node:path` and `node:os` remain available for path and OS operations.
- All project module imports must use `@/`, mapped to the project root in
  `tsconfig.json`. No relative imports, re-exports or dynamic imports. Built-in
  modules and external packages retain their normal module specifiers. Use ES
  imports except `require('@/dist/lock.node')`: Bun requires it for Node-API
  addons. Oxlint permits only that exact alias as a `require` import.
- Run `bun run lint` and `bun run format:check`; use `bun run format` to format.
  `sh scripts/check.sh` runs lint, formatting, tests and strict typechecking.
  Test files that assert on elapsed time or race short timers start with the
  line `// check.sh: serial`; they run alone after the parallel pass. The
  check fails when a parallel test file has a line matching its timing
  heuristic (a `performance.now() + N` deadline, a short `Bun.sleep` or
  `setTimeout`, an elapsed-time `toBeLessThan`); mark the file serial, or end
  that line with `// check.sh: parallel-ok <reason>` if it cannot race.
- The index is built in memory at startup from the notes and the committed
  vectors in `.agent/memory-vectors/v1/` (docs/how-it-works.md, "Index");
  only `prepare` and `gc` write there. Search outputs carry `index.buildMs`,
  a time: zero it before comparing two outputs in a test.
- The CLI caches each built index outside the repository
  (`src/index-cache.ts`; docs/how-it-works.md, "Derived index cache"). Its key
  holds the package version, `CHUNKER`, `FRONTMATTER` and `LEXICAL_PROFILE`, not the code:
  when a change alters what `buildIndex` returns without bumping one of them,
  bump `FORMAT` in `src/index-cache.ts`, and run the CLI from source with
  `IGLO_MEMORY_CACHE=off`. `buildIndex`, `search` and `status` use no cache
  unless given a folder, so tests stay out of the user's cache.
- To rerun the retrieval evaluation on v0.1 evaluation roots, run the new
  `prepare` on each root first: it migrates `.agent/memory-index/` into the
  v1 store with no provider call, so cached captures stay at $0.
- Source folders come from `.agent/memory.json` `sources`: read them with
  `sourcesOf(config)` (src/config.ts) and never hardcode `.agent/knowledge` or
  `.agent/decisions` in a command path. Root markers are named by
  `markerName` (src/vectors.ts).
- `search`, `status` and `get` take no lock; only `prepare` and `gc` do. Keep
  every store write whole (`atomicWrite`: temporary file, then rename) and
  every reader tolerant of a file that vanishes (`ENOENT` is absent, never
  invalid), or concurrent searches break.
- The JSON output is not a frozen contract: change it when that makes the tool
  more useful to agents. Additive fields keep `responseVersion`; removing,
  renaming or redefining a field bumps it. Keep error codes stable, and update
  `docs/how-it-works.md` and `docs/agent-skill/` in the same change.
- Report evaluation and provider costs as billed (`usage.cost`), never as cap
  reservations. Label estimates and key-usage deltas as such
  (docs/evaluation/paid-call-cost.md, "How cost is measured").
- The answer scorer (`scripts/retrieval-eval/answer-scoring.ts`) is not adopted
  until two people have calibrated it: never report its scores as results before
  that, and never save labels made by a model as human labels. Changing its
  model or prompt, or the reader prompt, needs a new set and new labels
  (docs/evaluation/answer-scoring/README.md).
- Private evaluation corpora stay outside the repository. Never put their
  content, quotes, queries or labels in commits, PRs or issues; describe one
  only as a private corpus with its size, and give aggregate results.
- Keep durable decisions and reproduction instructions in `docs/`. Keep run
  logs and task state outside tracked project files; do not commit `.ai/work`.

# CI

GitHub CI is not a test loop. These rules bind every session, worker and
reviewer:

1. Run all checks locally: typecheck, lint, tests, builds and the QA steps.
   `scripts/verify` (`--full`, the default) runs every step of `check.yml`
   in order; CI runs the same command (`check.sh` and `build.sh` alone are
   not enough: the CLI, terminal, clean-machine and install QA also run in
   CI). `scripts/verify --changed` is a faster gate for iteration only. Cross-compile the
   darwin/linux binaries locally if needed. Never push a branch or
   open/update a PR to find out whether something passes.
   In CI, tests run on macOS only in the release workflow, so a failure there
   usually shows up only after tagging. In tests that touch file names, encodings, symlinks,
   permissions, sockets or proxies, use what also works on macOS or skip with
   `test.skipIf(process.platform === 'darwin')`.
2. Push only code that is already green locally, with one push per PR whenever
   possible. No WIP pushes, no fixup pushes, no "let's see what CI says".
3. Workflow triggers stay narrow. "Check and build" runs on `pull_request` and
   on pushes to `main` only. "Release executables" runs only on `v*` tags and
   `workflow_dispatch`. Both cancel in-progress runs per ref.
4. If CI fails after a merge or tag, fix it locally first, then push once. Do
   not retrigger in a loop.
5. Cancel any of your CI runs that are queued or in progress and no longer
   needed.
6. On a pull request, "Check and build" runs only the format check when the
   change touches nothing but Markdown at the root or under `docs/` (the
   `scope` step in `check.yml`); pushes to `main` always run everything, and
   so does `scripts/verify --full` locally. Markdown that tests read stays on the full path:
   `docs/how-it-works.md`, `docs/agent-skill/**` and `docs/evaluation/**`.
   When a test or script starts reading another Markdown file, add it to that
   list in the same change.

# Production executable

- Run `sh scripts/build.sh` natively on Linux x64 (glibc, AVX2) or macOS arm64.
  Both release jobs use this path. Docker QA runs the resulting CLI offline.
  There is no separate container build. Keep the native lock addon embedded.
- Development stays on Bun 1.5.0. The build pins npm
  `bun@1.5.0` (runtime `1.5.0+9749a871a`) for
  experimental `build --compile --aot`. Older Bun can silently ignore the flag.
  Keep the help check and verify the compiler reports a build ID.
  Never float the compiler version or fall back to ordinary compilation.
- To update the compiler, follow docs/third-party.md, regenerate the license
  manifest, then run `sh scripts/package.sh` and
  `sh scripts/qa-install.sh dist/release`. Packaging checks
  `BUN_BE_BUN=1 dist/iglo.memory --revision` against the notices since
  `--version` drops the commit suffix. A relinked IGLO_MEMORY_BUN must support AOT.
