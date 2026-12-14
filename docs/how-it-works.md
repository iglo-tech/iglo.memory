# How it works

This is the detailed reference behind the [README](../README.md). The reasons
for these choices are in [design decisions](decisions.md). Retrieval internals
and provider limits are in the [retrieval design](retrieval-v2-design.md) and
[provider contracts](retrieval-contracts.md).

## Command contract

Run commands from anywhere inside the target Git worktree. A missing Git
executable does not prevent worktree discovery. Outside any Git repository (a
plain notes folder, such as an Obsidian vault), `init` sets up the current
folder, and every other command works in the nearest folder from the current
one up that holds `.agent/memory.json`. Inside a Git worktree the worktree's
root always wins. A bare repository, or a folder with neither, is
`REPOSITORY_INVALID`. Every command writes one JSON
object to stdout. `--help` (also `-h` or `help`) prints a usage object and exits 0. Prompts and progress use stderr. For `search` only, `--` ends options, so
`search -- "<query>"` accepts a query that starts with `-`; `search` also takes
`--path <prefix>` and `-n <k>` ([scope and count](#scope-and-result-count)).
Unknown options are rejected. Every successful command's object carries
`responseVersion: 3` (version 3 replaced the stored snapshot with the
committed vector store in v0.2.0; `search` carried version 2 before). Errors are JSON objects of the form
`{"error":{"code","message","action","retryable"}}`, with `retryAfterSeconds`
when a retry may help and fixed-vocabulary details such as `stage` and
`reason`, and exit with status 1. Success, including `found: false`, exits 0.
[Errors](#errors) lists every code. Error messages never include arbitrary
exception text, provider bodies, source text or keys.

`init` creates `.agent/memory.json` (only if it is absent), the source folders
it names (`.agent/knowledge` and `.agent/decisions` by default, see
[Configuration](#configuration)), `.agent/inbox` and
`.agent/memory-vectors/v1`, and adds `.agent/memory-vectors/** binary -diff`
to `.gitattributes` unless a line already says it (creating the file). A
`.gitattributes` that is a symlink or not a regular file is never followed or
written, by `init` or `prepare`: both leave it alone, say so on stderr, and
succeed. It adds an empty `.gitkeep` to `.agent/knowledge` and
`.agent/decisions` when absent, and to any configured source folder it had to
create, so Git keeps them in new clones. Outside Git it writes neither
`.gitattributes` nor `.gitkeep`. It preserves existing configuration and
Markdown. It does not call OpenRouter or embed anything. This file setup is
all or nothing: if a step fails, what `init` created is removed and
`.gitattributes` restored. Then it sets up the key (below).
`init --no-credentials` stops there: it never prompts, never needs a key,
and reports `credentialSource` as `status` would, for tools that set up a
repository without a terminal.

## Sources

Only Markdown files under the source folders are indexed:
`.agent/knowledge/**/*.md` and `.agent/decisions/**/*.md` by default, or the
folders `sources` in `.agent/memory.json` names ([Configuration](#configuration)).
`.agent/inbox` (unverified notes), the index itself and entries named `.git`,
`node_modules`, `dist`, `build`, `.env` or `.env.*` are excluded. Source symlinks
are rejected, and no symlink is followed in the last part of a path: notes are
opened with `O_NOFOLLOW`, folders are checked right before they are listed.
On Linux the walk goes by file descriptor: a source folder's first path
segment (`.agent` for the defaults, `docs` for `docs/adr`) is opened by path,
and every folder and note below it through its parent's open descriptor
(`/proc/self/fd/<parent>/<name>`). A parent folder swapped for a symlink
mid-scan is then never followed, so nothing outside the repository is read
through it, and the swapped path fails the scan with `SOURCE_INVALID`
(`symlink` or `not_directory`). A folder renamed or removed mid-scan is not an
error: the folder that was opened is read, and the next `prepare` picks up the
change. `status` reports which walk this machine takes as `sourceWalk`
(`descriptor` or `path`); the protection holds only under `descriptor`.
On macOS, and on Linux without `/proc`, each
path is resolved from the repository root and only its last part is checked:
a parent folder swapped for a symlink by a same-user process racing the scan
is still followed. The repository root and the folders above it are trusted
in both. Unreadable files, invalid UTF-8 and file or
folder names that are not UTF-8 fail preparation with `SOURCE_INVALID`, which
names every offending path (see [Errors](#errors)). A name that is not UTF-8
lists with U+FFFD in place of its bytes, so it also fails when it lists the
same as a real name beside it; neither is indexed until it is renamed. After
the first offending path, later files are only read and decoded, not chunked,
so a later file that cannot be chunked is not listed and `fileCount` is a
lower bound for `unprocessable`. If a source folder is missing while the
vector store's root marker says it held notes at the last `prepare`,
`prepare` and `gc` fail with `SOURCE_MISSING`, naming it in `paths`, and
delete nothing. A source folder under a missing folder is missing too. A
missing `.agent` is not
such a case: it holds `memory.json`, so every command fails first with
`CONFIG_INVALID`. A missing folder without a marker counts as empty, because Git does not
keep empty folders. An existing empty folder adds no documents, so recreating a
folder empty drops its notes on purpose. Markdown is never modified.

Every file uses the same Markdown heading, paragraph and code-block processing.
Line endings are normalized for indexing. Complete blocks are grouped toward a
soft target of 500 Qwen body tokens, so results stay focused. Leading YAML
frontmatter is indexed as body text in the first section; it never becomes a
heading. It shares a passage with the text after it unless together they exceed
the soft target. `prepare` also reads its flat keys into the note's
[`metadata`](#frontmatter-metadata). Embedding inputs carry the project name, source path and
heading ancestry as context. There is no local file length rejection or
truncation. An oversized block is split at source boundaries without dropping
text, so every passage fits the embedding model's input limit. If the provider
still rejects an input, `prepare` isolates it and skips its document (see
[Prepare](#prepare)).

Each list item and each table row of a passage is also indexed as an item of
its own, next to the passage, when the passage holds at least two of them.
An item is the item's lines (with its continuation lines and nested lists) or
the row, and it carries the passage's heading path and a lead: the table's
header row, or the first line of each list item it is nested in. Items in code
blocks and frontmatter are not indexed. Items are embedded and get their own
keyword statistics, but they are never returned on their own: a matching item
ranks its passage and moves the passage's snippet to it
([decision](decisions.md#index-list-items-and-table-rows-2026-12-04)).

## Index

There is no stored index to keep in sync. Every `search` and `status` builds
the index in memory at startup from two things in the repository:

- **The notes.** It walks the source folders ([Sources](#sources)), chunks
  every Markdown file into passages and items, and builds both BM25 indexes.
- **The committed vectors.** Each passage's and item's embedding is one file
  in `.agent/memory-vectors/` (below). For each unit it computes the file's
  key and reads it; only the buckets those keys fall in are listed.

`get` only scans and chunks. None of the three writes to the repository or
takes a lock; only `prepare` (and `gc`) write `.agent/memory-vectors/`. A
vector file, skip marker or bucket folder that `gc` deletes while a search
reads it counts as absent (the unit is unembedded), never as invalid.
A build `search` or `status` already made, in any worktree, is read from the
[derived index cache](#derived-index-cache) outside the repository instead.

### The vector store

```text
.agent/memory-vectors/v1/<profileShort>/<key[0:2]>/<key>.<vh8>.f32
.agent/memory-vectors/v1/<profileShort>/<key[0:2]>/<key>.skip
.agent/memory-vectors/v1/<profileShort>/roots/knowledge
.agent/memory-vectors/v1/<profileShort>/roots/decisions
.agent/memory-vectors/v1/<profileShort>/roots/source-<sha256(path)[0:16]>
```

- `key` is the SHA-256 of the embedding profile, the chunker version and the
  unit's `chunkHash` (the hash of exactly the text sent for embedding), as 64
  hex digits. An unchanged passage keeps its key, so its file is reused
  across edits elsewhere, branches and clones.
- `profileShort` is the first 12 hex digits of the profile: base URL, model,
  the dimension count asked for (4096 for the default Qwen model, otherwise
  none, so the model's own), input and query formatting, chunker, tokenizer.
  Changing any of them starts a new folder; the old one stays until
  `gc --all-profiles`.
- `vh8` is the first 8 hex digits of the SHA-256 of the file's bytes: the
  vector as little-endian float32 values, nothing else. Two branches that
  embed the same new passage (vectors differ in the last bits between calls)
  add two files with different names, so Git merges them without a
  conflict. Readers take the lexicographically first valid file of a key, so
  every machine picks the same one; `gc` deletes the other.
- `.skip` holds one line, `input_too_large` or `provider_rejected`: the
  provider cannot embed this unit. Its document is left out of the index, as
  `prepare` left it out, and listed in `skippedDocuments`. No command
  retries it; delete the marker to make `prepare` try again.
- `roots/` holds one empty marker per source folder that held notes at the
  last `prepare`: `knowledge` and `decisions` for the default folders (as
  v0.2.0 wrote them), `source-` and the first 16 hex digits of the SHA-256 of
  the folder's repository-relative path for any other configured folder.
  They protect against a missing folder (Git drops empty ones) deleting every
  vector: see `SOURCE_MISSING` below. A marker of a folder no longer
  configured guards nothing and is left alone.

In a Git worktree, `init` and `prepare` add `.agent/memory-vectors/** binary -diff` to
`.gitattributes`, so Git never shows or merges vector bytes as text.

Every vector file is checked when read: its bytes must match `vh8`, their
length must be a nonzero multiple of 4 (exactly 4 × 4096 for the default
model), and every value must be finite and not all zero. A file that fails is
ignored and listed, by repository-relative path, in `index.invalid` (at most
20); its unit counts as unembedded unless another file of its key is valid.
For a model without a fixed dimension count, the count is taken from the
files: two valid files of different lengths fail the command with
`INDEX_INVALID` (`reason: "dimension_mismatch"`, `files` names both). Every
folder is opened without following symlinks; a folder that is a symlink or a
file is `INDEX_INVALID` (`reason: "not_directory"`). A symlinked vector file
is ignored like a damaged one.

### Startup time and limits

Without the cache, the build reads every note and every vector file on each
run. Measured on 2026-12-06 (AMD Ryzen 5 5600, NVMe, Bun 1.4.5; whole
`status` or `search` process, p50; [decision](decisions.md#derived-index-cache-2026-12-06)):

| Corpus                         | Vectors | Cold, uncached | Warm, uncached | Cold, cached | Warm, cached |
| ------------------------------ | ------- | -------------- | -------------- | ------------ | ------------ |
| Private notes, 61 files        | 917     | 0.61 s         | 0.49 s         | 0.11 s       | 0.06 s       |
| Benchmark fixture, 1,461 files | 28,989  | 7.2 s          | 4.2 s          | 1.1 s        | 0.94 s       |

`index.buildMs` in `search` and `status` reports the build alone. The
question's embedding is sent before the build starts whenever the store has a
folder for this model, so the two overlap.

### Derived index cache

`search` and `status` keep what a build read and computed in a local cache,
never in the repository: every source, passage and item, both BM25 indexes,
and every vector with its norm in one binary pack. A later run with the same
content reads that one file instead of chunking every note and opening every
vector file. The result is the same as an uncached build, `buildMs` apart.

An entry's key is a digest of content and settings only, never of the
worktree's path: the iglo.memory version, the chunker, frontmatter and BM25
profiles, the
byte order, `.agent/memory.json`, the embedding profile, the path and raw
bytes of every note, and the name of every vector file and skip marker in the
active profile. Vector file names carry a digest of their bytes, so worktrees
and clones with the same notes and store share one entry. Every run still
reads and hashes every note and lists the store (0.16 s on the fixture); a
change to any note, config setting, vector file or skip marker is a new key.

A vector file damaged in place keeps its name, so each worktree also keeps a
stamp: the status (size, times, inode) of every store file when the entry was
last checked against them. While the stamp matches, a hit reads no vector
file. Otherwise, as on a worktree's first use, the store is read as an
uncached build reads it, and the entry is used only if the result is the
same; a worktree whose store differs never replaces the shared entry. A
store file changed in the last two seconds gets no stamp, since a rewrite
within the same timestamp would keep its status (the same rule as the
"racy" window of the note scan), and a build that could not read a vector
file is not saved.

Entries live in `index/v1/` under the [paid-call cache](#paid-call-cache)
folder, with the same 0700 folders and 0600 files; `IGLO_MEMORY_CACHE=off`
turns both off and `IGLO_MEMORY_CACHE_DIR` moves both. An entry is written to
a temporary file, synced and renamed into place, so concurrent runs never see
a partial one and need no lock. An entry that fails its checksum, an
unreadable folder or a failed write means an uncached build, never a failed
command. The eight most recently used entries are kept, up to 2 GiB together
(the newest always stays). An entry is about the size of the vector store
plus the notes (515 MB on the fixture, 17 MB for 61 notes). It holds the notes'
full text, so treat the folder like the repository.

## Prepare

`prepare` scans the sources and brings the vector store up to date. For each
unit (passage or item) of a document it takes, in order: a valid file already
in the store; a vector of the v0.1.x index in `.agent/memory-index/` (see
below); the [paid-call cache](#paid-call-cache); the provider. Each new vector
is written as its own file at once (a temporary file renamed into place, then
read back and checked), so an interrupted run keeps what it paid for. With
the default Qwen model a request holds at most 32 inputs and 32,768 input
tokens. An unchanged rerun reads, checks and embeds nothing new.

Before it sends anything, `prepare` runs a preflight. It counts the tokens of
every unit that is neither in the store nor in the cache, checks each against
the model's input limit and estimates the cost from the highest price OpenRouter
lists for the model (`src/pricing.ts`; an unlisted model is priced at
$1 per million tokens). When the estimate exceeds the cap, it fails with
`COST_CAP_EXCEEDED` before resolving the key or making any request. The cap is
$1.00 per run; set `IGLO_MEMORY_PREPARE_MAX_USD` to change it (`0` allows only
fully cached runs). The error's `estimatedUsd`, `capUsd`, `inputs` and `tokens`
say what the run would have sent.

One bad document never stops a run partway. A document with a passage over the
model's input limit is skipped before anything is sent. When the provider
rejects a request as invalid input (HTTP 400, 413 or 422), `prepare` splits the
batch until the rejected passage is isolated, skips that passage's document and
embeds the rest. The unit that could not be embedded gets a `.skip` marker
with the reason, so later runs and `search` leave its document out without
asking the provider again; skipped documents are listed in
`skippedDocuments`. Skipping needs the provider to accept other inputs in the
same run. If it has accepted none, a rejection looks like a model or request
problem rather than a bad document. Then, after at most three isolated
rejections or once every input was rejected, `prepare` fails with
`EMBEDDING_FAILED` and writes no skip marker (vectors it already wrote stay).
The error's `sources` lists the documents whose passages were rejected. A
response is cached only when the product's own parser accepts it, so a
malformed expansion or rerank reply is fetched again on the next search.

Then `prepare` writes the root markers (a marker for each present root with
at least one unit, none for a present root without), adds the
`.gitattributes` line if missing, and runs [`gc`](#status-and-gc). Commit
`.agent/memory-vectors/` with the notes.

**Migration from v0.1.x.** When `.agent/memory-index/snapshot.json` (index
schema 4, written by v0.1.19 and earlier) is present, `prepare` reads its pack
and any vectors an interrupted run staged in `.agent/memory-index/vectors/`,
writes every vector the notes still use under its new key, for any model, with
no provider call, checks each file, and only after the whole run succeeded
deletes `.agent/memory-index/`. `migratedFromV4` counts the vectors moved. A
damaged or incompatible old index (another model or project, or an older
schema) is not an error: its vectors are not used and `prepare` embeds as
usual (the paid-call cache usually has them). `search`, `get`, `status` and
`gc` never read or delete the old folder. There are no root markers before the
first migration, so the old snapshot's documents guard the source roots
instead: a root missing while the snapshot holds documents from it is
`SOURCE_MISSING`, and nothing is moved or deleted.

Embedding requests retry temporary network failures, timeouts, HTTP 408, 429
and 5xx. They honor `Retry-After` and are bounded to four attempts and a
two-minute budget per request. A wait longer than the budget left is not
slept: the error reports it in `retryAfterSeconds`. Permanent errors (a
rejected key, no credits, an unknown model, a certificate failure) do not
retry. An HTTP 400 whose reply says the model is unknown or retired fails at
once with `MODEL_UNAVAILABLE` instead of isolating inputs.

When stderr is a terminal, `prepare` prints scan and per-batch progress there.
Without a terminal (agents, cron) it prints no progress.

Output: `responseVersion` (3), `project`, `documents`, `chunks`, `items`
(list items and table rows indexed next to their passages; skipped documents
excluded), `written` (vector files written: migrated, from the cache or
embedded), `removed` (files `gc` deleted), `migratedFromV4`, `reusedVectors`
(already in the store), `cachedVectors` (taken from the paid-call cache),
`embeddedVectors` (sent to the provider), `skippedDocuments` (each with
`source` and `reason`: `input_too_large` or `provider_rejected`) and `cost`:
`{ "estimatedUsd", "capUsd", "spentUsd", "requests", "unknownCostRequests" }`.
`spentUsd` sums the `usage.cost` the provider reported for this run's requests;
`unknownCostRequests` counts requests whose bill could not be read (a failed
or interrupted request), which `spentUsd` therefore leaves out.

## Search

`search` builds the [index](#index) from the notes as they are now, so its
results always describe the current Markdown. It never writes to the
repository.

**Units without a committed vector.** A passage or item whose key has no valid
file in the store (a note edited or added since the last `prepare`, or a
repository still on the v0.1.x index) is _unembedded_. Search first looks for
its vector in the [paid-call cache](#paid-call-cache). What is still missing
is embedded on the fly, into the cache only, when the token estimate of all of
it costs at most `search.autoEmbedCapUsd` (default $0.01; `0` turns it off;
[configuration](#configuration)). These requests run beside the question's
embedding, without a backup request (a hedge would bill a whole batch twice),
and get at most 10 seconds, ending at least 8 seconds before the search
deadline. A rejected key, exhausted credits or an unavailable model fail the
search with their usual codes; any other failure (5xx, 429, a timeout, a
refused input) leaves those units unembedded and the search goes on. An
unembedded unit is still matched by BM25 but not by vector. While any is left,
the abstention rule (step 4) is off, because the best cosine it compares with
may be missing, and `confidence` is `unrated`. A unit with a skip marker is
not unembedded: its document is left out, as `prepare` left it out.

`index` reports `{ "vectors", "unembedded", "autoEmbedded", "skipped",
"invalid", "buildMs", "profile" }` (see [status](#status-and-gc)), and
`stale` is `true` when `unembedded` or `autoEmbedded` is nonzero: the
committed store lacks vectors of these notes, so run `prepare` and commit
before relying on other clones having them. Without any vector, committed or
filled on the fly (a repository never prepared, or `autoEmbedCapUsd: 0`),
there is nothing to compare the question with: it is not embedded at all (no
request, no cost), and search ranks by BM25 alone before the rerank.

For a non-empty index, search:

1. embeds the original question and scores it against the vectors and
   BM25 statistics, of passages and of items separately. The BM25 query drops words that frame a question rather
   than name its topic (czy, mogę, jak, się, how, can, the…), but keeps words
   in backticks and command-line flags. Each remaining word matches as
   written, and also by its first six letters at half weight, so `deployować`
   finds `deploy` and `Paragonu` finds `Paragon`. A word that matches nothing
   either way falls back to vocabulary words that share most of its character
   trigrams (the first four such words, and never an identifier with a digit,
   `_` or `.`)
   ([decision](decisions.md#polish-aware-lexical-search-2026-12-03));
2. fuses both passage lists with reciprocal-rank fusion (constant 60) into at
   most 40 candidates, and both item lists the same way;
3. sends the original question to the `mongodb/rerank-2.5` reranker (Voyage
   rerank-2.5) with 32 complete candidate passages and the best items, 40
   documents in all (more passages when there are fewer items). The 32 always
   include the top eight of each list, so a passage only one list found is
   not cut. An
   item and its passage are one result, scored by the better of the two; the
   passage is returned once. Search keeps up to eight passages above a fixed
   score cutoff;
4. abstains, returning no passages, unless the best rerank score of a passage
   (item scores do not count here) is at least
   0.85, or at least 0.025 above the best embedding cosine of the original
   question. A question that fails both found passages on the right topic
   that the reranker does not judge to answer it. Open questions (how does X
   look, how do I, why) need only a lift of −0.0875, because a passage on
   their topic is the answer
   ([decision](decisions.md#open-questions-relax-the-lift-rule-2026-12-03)).
   An open question, or a permission question (czy wolno mi X-ować, czy mogę
   X-ować, can I X), which the rule on its topic answers, needs no lift at all
   when its best rerank score is at least 0.61: its cosine to the answer can
   be as high as the rerank score, or higher
   ([decision](decisions.md#permission-and-how-to-questions-2026-12-03)). Results kept only by a lift
   below 0.07 are marked low confidence. This check applies only to the
   default Qwen embedding model, for which it was calibrated
   ([decision](decisions.md#abstain-less-recall-first-lift-threshold-2026-12-03));
5. when step 4 abstains but the best passage is in a grey zone below the rule
   (a rerank score at least the cutoff and a lift of at least −0.15), asks an
   answer judge, `openai/gpt-6-luna` with reasoning `none`, whether one of the
   best passages answers the question. It reads the question and the five
   best passages in rerank order, whatever their score, each with its path,
   heading path and text (a passage over 2,000 code points as the 2,000
   around its excerpt). It returns, for each passage, whether it answers and
   a verbatim quote of the answer. An answer counts only when its quote is in
   that passage. If one passage answers, search returns its results as in
   step 3, plus any quoted passage below the cutoff, with
   `confidence: "low"`: the quoted passages first, then the others, each in
   rerank order, so the top result is one the judge quoted; otherwise it
   abstains. The judge decides only
   whether the notes answer: passwords and other values in the notes are
   answers like any other text. It runs on about 3% of answerable questions
   in the evaluation sets, and on 9% of all of them
   ([decision](decisions.md#ask-a-model-when-search-would-abstain-2026-12-04),
   [follow-up](decisions.md#judge-the-five-best-passages-2026-12-04),
   [order](decisions.md#judge-quoted-passages-first-2026-12-04)).

Query expansion is off. It asked a model for up to two keyword variants, two
rephrasings and one short hypothetical passage, and searched with those too.
Turning it off changed no abstention outcome on any evaluation set and kept
useful@8 and nDCG@8 within noise, and it removes about 1.5 s and a third of
the bill from each search
([decision](decisions.md#turn-query-expansion-off-2026-12-03)). The code stays,
with a vetted model pinned, so it can be turned back on (`EXPANSION_ENABLED`
in `src/config.ts`). When it is on, a generated variant that loses or invents
an exact name, flag, path or number, or is otherwise malformed, is dropped and
the others are kept; if all are dropped, search uses the original question
alone.

A failure of the question's embedding (or of expansion, when on) is an error:
there is no keyword-only fallback. A failure of the rerank or of the answer
judge degrades the search instead, and the response lists it in `degraded`
([decision](decisions.md#clear-actionable-failures-2026-12-04)):

- **Rerank failed with a retryable error** (network, timeout, 429, 5xx, an
  invalid reply, or its share of the deadline ran out: the rerank stops half
  a second before the search deadline, reported as `SEARCH_TIMEOUT` with
  `reason: "deadline"`): search returns the best eight fused candidates in
  fusion order, unchecked by the reranker, with `confidence: "unrated"`.
  Abstention needs rerank scores, so it does not run, and neither does the
  judge. Read the passages before relying on them, or retry after
  `retryAfterSeconds`. A rerank failure that a retry cannot fix (a rejected
  key, no credits, a retired model, a refused request, a question too long)
  fails the search with that error, so it is never hidden behind unreranked
  results on every search.
- **Judge failed** (any error): it waits at most 3 seconds, and stops half a
  second before the search deadline. When it fails or runs out of time,
  search abstains as it would without it and reports `judge.status:
  "failed"` with a `reason` and `code`. The judge runs only after the
  embedding and rerank succeeded with the same key, so a key or credit
  problem there shows on the next search's embedding.

Each `degraded` entry is the error as a failed command would report it
(`code`, `message`, `action`, `retryable`, `retryAfterSeconds`, `stage`,
`reason`, and `keySource` for a rejected key) plus its `effect`: `unreranked` or `abstained`. The key is absent
when nothing degraded. Evaluation scripts run search with `strict: true`, so
a failed rerank fails them instead. One 30-second deadline covers
loading, all provider calls and output. Each provider request is
limited to ten seconds and the remaining time. Each stage sends at most two
requests. When a query embedding has not answered after 750 ms (about 4 of 5
searches), search sends one identical backup request and uses whichever
answers first. Otherwise
a transient failure gets one retry. A repository without notes returns no
results without a key or network. When neither list finds any candidate (no
vectors, and no word of the question in the notes), search returns
`found: false` with `reason: "no_relevant_passages"` without a rerank.

### Scope and result count

`search [--path <prefix>]... [-n <k>] "<query>"` narrows the same pipeline; it
is not a second mode ([decision](decisions.md#scope-search-to-a-path-prefix-2026-12-04)).

- **`--path <prefix>`** searches only indexed files at or under a
  repository-relative prefix: a folder such as `.agent/decisions` or a file
  such as `.agent/knowledge/auth.md`. Repeat it to search several; a file in
  any of them counts. `--path=<prefix>` also works. A prefix matches whole
  path segments and is case-sensitive: `.agent/decision` does not match
  `.agent/decisions/x.md`. Leading `./`, repeated `/` and a trailing `/` are
  ignored. An absolute path, a `..` segment, a value starting with `-` or one
  that names the whole repository (`.`) is `ARGUMENT_INVALID`. Every prefix
  must match: if any one has no indexed passage under it, the search is
  `PATH_NOT_FOUND`, not an empty or narrower answer, and `paths` lists each
  such prefix, so a typo never reads as "the notes do not say", even beside
  prefixes that match. The question's embedding, already sent, is aborted.
- **The scope applies before candidates are chosen.** Each vector and BM25
  list, of passages and of items, keeps only passages in scope before it is
  cut to its top 40, so a folder with few files is not crowded out by the
  rest. BM25 statistics stay those of the whole index. Fusion, the rerank
  pool, abstention (its best cosine is the best in scope) and the answer
  judge all see only passages in scope: a scope that lacks the answer
  abstains, one that holds it answers. The rerank and judge requests differ
  from the unscoped ones, so they are paid once and cached under their own
  keys.
- **`-n <k>`** (`--limit <k>`, 1 to 8, default 8) returns at most `k`
  results. It only cuts the returned list: ranking, abstention, `found`,
  `confidence` and the passages the judge reads are those of the full search,
  and the requests are the same, so a cached search stays cached.
- A scoped response also carries `paths`, the normalized prefixes. A search
  without `--path` and `-n` sends the same requests and prints the same output
  as before.

With `IGLO_MEMORY_TIMINGS=1`, any command also prints one JSON line to stderr:
each stage's start and duration in milliseconds (startup, config,
index with its scan, vectors and lexical parts, auto embedding, each provider
request's headers and body, the candidate stages, fusion, rerank, judge,
excerpts, output; for `prepare`, scan, vectors, legacy and gc). It holds no query or note
text. `scripts/search-timings.ts` and `scripts/benchmark.ts` use it.

Each result has `score` (the ordinal rank `1`, `0.5`, `0.333333`…, not a
probability), `passageId`, `source`, `heading`, `startLine`, `endLine`, a
`snippet` of at most 400 Unicode code points and a `snippetSpan`, and
`metadata` when the passage's note has [frontmatter metadata](#frontmatter-metadata).
The snippet is
the window of the passage that best matches the question's terms; `…` marks
text cut before or after it. When an item of the passage scored better than the
passage, the snippet is the best such window that holds the whole item (or lies
inside an item longer than 400 code points). `snippetSpan` gives the snippet's code-point
offsets in the source and its start and end line and column. The response also
carries `query`, `paths` (scoped searches only), `responseVersion` (3), `scoreKind`,
`retrievalRevision` (`qwen-voyage-v8`), `index`, `stale` and `found`, and, for a non-empty
index, `expansion`: `{ "status", "variants", "dropped" }`. With expansion
off, `status` is `off` and both counts are 0. When it is on, `status` is
`complete` when no generated variant was dropped, `partial` when some were
dropped and others used, and `skipped` when all were dropped and only the
original question was searched; `variants` counts the variants used and
`dropped` the rejected ones. `judge` is `{ "status" }`: `not_run` when search
kept its results or the best passage was below the grey zone, `answered` when
the judge quoted a passage that answers and the results are returned,
`not_answered` when it found none and search abstained, and `failed` (with
`code`, the [error code](#errors), and `reason`, its finer cause such as
`timeout`, `rate_limit`, `provider`, `invalid_response` or `budget`) when the
call failed and search abstained. `found` is
`true` when `results` is non-empty, and then `confidence` is `high`, `low` or
`unrated`. `low` means the best passage only just cleared the abstention check:
in calibration about a third of those questions were not answered by the notes,
so read the passages before relying on them. `unrated` means the embedding model
has no calibrated check, that some units are unembedded (see `index`), or that
the rerank failed and the results are unreranked (see `degraded`). Otherwise `found` is `false`, and `reason` is
`no_relevant_passages` (search ran and abstained, no passage passed the
cutoff, or no candidate was found) or `empty_index` (the notes have no
passages; nothing was sent to a provider, unless vectors of deleted notes left
in the store started the question's embedding, which is then aborted and
counted in `cost`). `cost` reports this search's provider use: `spentUsd` (billed cost
from provider responses), `unknownCostRequests`, and per call type
(`embedding`, `expansion`, `rerank`, `judge`) the calls served from the cache
(`cached`), the calls sent (`paid`; embeddings count inputs), the HTTP
`requests` made, backup and retry requests included, and their `spentUsd`.
On a cold search `unknownCostRequests` is often 1. Search sends the question's
embedding request before it builds the index, so the two overlap; index errors
are still reported first and abort the request. When the question's embedding
takes over 750 ms, search sends one identical backup request and aborts
whichever loses. In live measurements that happened on about 4 of 5 searches,
about $0.0003 per 1,000 searches. The aborted request returns no response, so its bill
cannot be read. The provider may still charge it (about $0.0000003 for one
question). In 277 measured searches, every unknown cost was such a request.

## Get

`get <passageId> [<passageId>...]` prints passages that search returned, in
full. Use it when a `snippet` is cut off (`…`) or the answer needs the rest
of the passage. It scans and chunks the notes as search does, and reads no
vector, no credential and sends no provider request, so it works offline and
without a key. It returns the passage's text as is, like search.

```json
{
  "responseVersion": 3,
  "passages": [
    {
      "passageId": "sha256:<passage hash>",
      "source": ".agent/knowledge/authentication.md",
      "metadata": { "status": "accepted", "date": "2026-08-12" },
      "heading": "Refresh token rotation",
      "headings": ["Authentication", "Refresh token rotation"],
      "startLine": 42,
      "endLine": 68,
      "span": {
        "start": 1834,
        "end": 3120,
        "startLine": 42,
        "startColumn": 1,
        "endLine": 69,
        "endColumn": 1
      },
      "text": "## Refresh token rotation\n\nWhen the access token expires, …"
    }
  ]
}
```

`passages` follows the order of the IDs; a repeated ID appears once.
`metadata`, as in search, is present only when the note has
[frontmatter metadata](#frontmatter-metadata). `headings` is the passage's heading path. `span` counts code points into the
note as prepared (line endings normalized), with an exclusive `end`, like
`snippetSpan`; `text` is exactly those characters. Only the passage IDs search
returns are accepted, not those of list items or table rows: a passage holds
all its items. An ID is a hash of the path, span and text, so it changes when
`prepare` reads a changed note. One unknown ID fails the call with
`PASSAGE_NOT_FOUND` (`reason: "unknown_id"`, `passageIds` lists every unknown
ID): search again. A malformed ID has `reason: "malformed_id"` and is not
echoed. Since `get` reads the notes as they are now, a passage edited or
deleted after the search that returned it is not found either.

## Frontmatter metadata

A note's leading YAML frontmatter becomes a small `metadata` object that search
returns with each result and `get` with each passage, so an agent can see, for
example, that a decision is `superseded` before citing it. It is informational:
nothing is ranked, filtered or hidden on it, and the frontmatter text stays in
the first passage, embedded and searchable as before.

```markdown
---
status: superseded
date: 2026-11-30
tags: [auth, tokens]
---

# Session tokens
```

gives `"metadata": { "status": "superseded", "date": "2026-11-30", "tags": ["auth", "tokens"] }`.

- **Flat keys only.** A value is kept when it is a scalar on one line (plain,
  `'single'` or `"double"` quoted) or a list of such scalars (`- item` lines
  or `[a, b]`). Plain `true`/`false` and plain decimal numbers keep their
  type when they read back as written; everything else, dates and versions
  such as `1.10` or `-0` included, is a string. A value holding a control
  character (U+2028 and U+2029 included) drops its key. A nested mapping or
  list, a block or multi-line scalar, an empty value, an anchor, an alias or a
  tag drops that key only. Tags are never resolved, so nothing in a note runs.
- **Invalid frontmatter gives none.** A duplicate key, an unterminated quote
  or `[` list, or a line outside any key means no `metadata` for that note.
  So does text after a closing `]`: `title: [WIP] notes` is not valid YAML
  (quote it: `title: "[WIP] notes"`), and the whole frontmatter is
  discarded, not just `title`. `prepare` never fails on frontmatter.
- **Bounded.** At most 16 keys (the first ones in the file; integer-like keys
  such as `2024` are listed first in the JSON object); a key of at most 64 code
  points; a string of at most 200; a list of at most 16 items of at most 64;
  at most 2,048 characters as JSON. A key whose value is over a limit is
  dropped, never truncated.
- **Omitted when empty.** A note without frontmatter, or with none of it
  kept, has no `metadata` field.

Metadata is read from the note each time the index is built, so it is always
current, as is the note
([decision](decisions.md#frontmatter-metadata-2026-12-04)).

## Paid-call cache

Every paid provider call goes through a persistent, content-addressed cache
shared by all worktrees of the user. Keys hold no source text, only hashes:

| Call      | Key                                                                                                   |
| --------- | ----------------------------------------------------------------------------------------------------- |
| Embedding | model, requested dimensions (none today), SHA-256 of the exact input text                             |
| Expansion | model, prompt version (hash of the request minus the question), hash of the question                  |
| Rerank    | model, hash of the question, hashes of the documents in order, hash of the options                    |
| Judge     | model, prompt version (hash of the request minus the user message), hash of the question and passages |

Embeddings are cached per input, so a request with some cached inputs sends
only the others. A changed passage, question, model, prompt or option is a new
key; nothing is ever invalidated in place. Only successful, well-formed
responses are stored: errors, truncated expansions and rate limits are not.
An embedding entry stores the float32 vector the parser would keep; an
expansion, judge or rerank entry stores the provider's response body. Either way the
search code parses the same values it would have received, so a cached search
ranks exactly as an uncached one given the same provider responses.

Each entry is written to a temporary file, synced, renamed into place and its
directory synced, as soon as its call completes. An interrupted `prepare` or
search therefore keeps everything it already paid for. An entry that fails its
checksum or key check is ignored and fetched again. If the cache cannot be
written, commands still work; they just do not cache.

The cache is at `$XDG_CACHE_HOME/iglo.memory`, else `~/.cache/iglo.memory`
(`~/Library/Caches/iglo.memory` on macOS, `%LOCALAPPDATA%\iglo.memory` on
Windows), with 0700 directories and 0600 files. Its `index` folder is the
[derived index cache](#derived-index-cache). `IGLO_MEMORY_CACHE_DIR` (an absolute path) moves it.
`IGLO_MEMORY_CACHE=off` turns it off; calls are then still metered for `cost`.
Deleting the folder is always safe. It holds vectors, expansion responses
(which restate questions) and rerank responses (which quote passages), so treat
it like the index. Nothing removes old paid-call entries yet.

## Status and gc

`status` builds the [index](#index) as search would, without any provider
call, and reports: `responseVersion` (3), `project`, `layout` (`v1`),
`documents`, `chunks`, `items`, `index`, `stale`, `skippedDocuments`,
`lexicalProfile`, `sourceWalk` and `credentials`.

`index` is `{ "vectors", "unembedded", "autoEmbedded", "skipped", "invalid",
"buildMs", "profile" }`. The counts are of distinct vector keys: `vectors`
have a valid committed file, `unembedded` units of indexed documents have
none (`status` never embeds, so `autoEmbedded` is 0), `skipped` counts the
documents left out by a skip marker. `invalid` lists, by repository-relative
path, up to 20 vector files or markers that failed their checks (`gc` deletes
them). `buildMs` is the startup build time, and `profile` the embedding
profile's digest. `stale` is `true` when `unembedded` is nonzero: run
`prepare` and commit. `skippedDocuments` lists each skipped document with its
`reason`, as `prepare` reported it. Notes that cannot be read fail with
`SOURCE_INVALID`, as in `prepare`.

`sourceWalk` is `descriptor` when the notes are walked through open folder
descriptors (Linux with `/proc`), and `path` otherwise (macOS, or Linux
without a usable `/proc/self/fd`). Only `descriptor` refuses a parent folder
swapped for a symlink mid-scan (see [Sources](#sources)).

`credentials` says where a key would come from, never the key:
`{ "source" }` with `environment`, `saved`, `legacy` (the old
`~/.config/iglo.mem` location; `init` moves it) or `missing`, or
`{ "source": "invalid", "code", "location" }` when the saved file fails its
checks.

`gc` scans the notes and deletes, in the active profile's folder only: vector
files and skip markers of keys no current unit has, files that fail their
checks, the duplicate files of a key other than its winner, skip markers of
keys that now have a vector, files in a bucket that does not match their
key, and leftover temporary files (in the buckets, beside them and in
`roots/`). Unknown file names are left alone. A vector file that cannot be
read (permissions, I/O) is not invalid: it is skipped as if absent, never
deleted. `gc --all-profiles` also deletes the folders of every other
profile (another model or setting). Before deleting anything it checks the
root markers: when a source root is missing but held notes at the last
`prepare`, it fails with `SOURCE_MISSING` and deletes nothing. `prepare` ends
with the same `gc`. Output: `responseVersion`, `project`, `removed` (files
deleted), `retainedVectors` and `removedProfiles`.

## Freshness, worktrees and locking

Commit `.agent/memory-vectors/` with the notes: a clone or a new worktree then
searches at once, paying only for the question's embedding. A note changed
since the last `prepare` is still searched (see [Search](#search)), and
`stale` says so. Run `prepare` before committing note changes so other clones
get their vectors.

Budget for the folder's size: with the default model each passage's and each
item's vector is a 16 KiB file. Items made two to three times as many vectors
in the corpora measured, most of them notes kept as lists. A change to one
note adds only the files of its changed passages, and `gc` deletes the files
of passages no note has any more, so history grows with what changed, not
with the size of the index.

Only the writers, `prepare` and `gc`, take an exclusive OS lock on the
worktree directory; they wait up to five seconds for it before failing with
`INDEX_BUSY`. `search`, `status` and `get` only read, and take no lock: any
number of them run at once, and alongside a long `prepare`. They can read
because every file `prepare` writes appears whole (written to a temporary
file, then renamed) and every file `gc` deletes simply vanishes, which a
reader counts as absent. A search during a `prepare` sees the vectors written
so far and embeds or word-matches the rest, as for any stale note. A stopped
process releases its lock through the OS.

## Configuration

`init` writes:

```json
{
  "project": "your-repository",
  "embedding": { "model": "qwen/qwen3-embedding-8b" }
}
```

`project` defaults to the worktree directory name. The endpoint is fixed. The default Qwen
profile has 4096 dimensions. Explicitly configured OpenAI embedding models keep
their known token-counting profile; other models use one-input requests and a
conservative size policy (see [provider contracts](retrieval-contracts.md)).

Changing the model or the chunking rules starts a new profile folder in
`.agent/memory-vectors/v1/`: until `prepare` runs, every unit is unembedded
(search embeds them within its cap, or matches by words only, and reports
`stale`). Changing the project name changes every passage's embedded text,
so every key, with the same effect. Rotating the key does not require
re-embedding.

`search.autoEmbedCapUsd` is optional: the most one search may be estimated
to spend embedding units the committed store lacks (default `0.01`, `0`
turns it off). It must be a non-negative number, or the config is
`CONFIG_INVALID`. `IGLO_MEMORY_AUTO_EMBED_CAP_USD` overrides it; an invalid
value there is `SETTING_INVALID`.

`sources` is optional: the folders to index, as a non-empty list of distinct
repository-relative paths, such as `["docs", "adr"]`. Paths use `/`, with no
leading or trailing `/`, no empty, `.` or `..` segment, and no backslash; no
path may lie inside another (compared without case), and none may be or lie in `.agent`'s
`memory-vectors`, `memory-index` or `inbox`, or `.git` (compared without
case). An invalid list is
`CONFIG_INVALID`. Without it, `.agent/knowledge` and `.agent/decisions` are
indexed, as before. Changing `sources` changes only which notes are indexed: a
note keeps its vectors as long as its path does not change. Versions before
v0.3.0 ignore `sources`: their `prepare` indexes only the default folders and
deletes the configured folders' vectors as unused. Upgrade everyone who runs
`prepare` before adding it.

`retrieval.model` and `judge.model` are optional: each replaces a pinned
model (`mongodb/rerank-2.5` for ordering, `openai/gpt-6-luna` for the answer
judge) with another OpenRouter model ID, a single non-empty line like
`embedding.model`, in the `vendor/model` form OpenRouter uses (anything else,
including a `~` alias, is `CONFIG_INVALID`: an override is pinned like a
default). They are a way out when OpenRouter renames or retires a
model before a new release follows; remove them to use the pinned defaults
again. `voyageai/rerank-2.5`, the reranker's ID until v0.1.5, reads as
`mongodb/rerank-2.5`. The score cutoff and the abstention rule are calibrated
for the pinned reranker, so with another `retrieval.model` both are off:
search returns the reranker's top results with `confidence: "unrated"` and
never asks the judge. With another `judge.model`, an answer search keeps only
because that judge said so is `confidence: "unrated"` instead of `"low"`.
Cached replies are keyed by model ID, so a replaced model never reuses the
default's answers. See [model replacement](model-replacement.md).

## Credentials

Run `iglo.memory init` in a terminal. If no key is available, it asks for an
OpenRouter key with input hidden and saves it to
`~/.config/iglo.memory/credentials.json`. Create a key at
<https://openrouter.ai/settings/keys>.

This is one plaintext file shared by your repositories and worktrees. The
directory is 0700 and the file 0600, private to your OS user. The key is never
copied into the repository. Cancellation or a failed save preserves the previous
key. `init` does not test the key against OpenRouter.

`OPENROUTER_API_KEY` overrides the saved key without changing it.
`iglo.memory init --reset-credentials` replaces the saved key interactively. It
checks the existing `~/.config/iglo.memory` folder and file before prompting,
so it does not repair them: if they have unsafe permissions
(`CREDENTIALS_INVALID`), run
`chmod 700 ~/.config/iglo.memory && chmod 600 ~/.config/iglo.memory/credentials.json`,
or delete a damaged file and run `init` again. The tool trusts other processes
running as your OS user; it is not a secret vault. Keep your home and
credentials directory outside Git repositories.

`prepare` and `search` never prompt. They need a key only when making a provider
request, so a repository without notes can be searched without a key or network,
and a `prepare` whose passages are all stored or cached needs no key.

### Moving a key saved by iglo.mem

The CLI was renamed from `iglo.mem`. When
`~/.config/iglo.memory/credentials.json` is absent, the key saved at
`~/.config/iglo.mem/credentials.json` is still read, with the same ownership,
permission, link and repository checks; `prepare`, `search` and `status` only
read it. `iglo.memory init` copies it to the new location: it creates the new
0700 folder and the 0600 file only if the file is still absent (a key saved
meanwhile is never replaced), and reports `credentialsMigrated: true`. The
legacy file is left unchanged, so an older `iglo.mem` binary keeps working;
delete it once none needs it. An unsafe legacy file is never copied: it fails
with `CREDENTIALS_INVALID` (`location: "legacy"`). Then run
`iglo.memory init --reset-credentials`, which never reads it, or fix its
permissions. To move the key by hand, keep the new directory 0700 (a plain
`mkdir` is usually 0755 and fails):

```sh
install -d -m 700 ~/.config/iglo.memory
mv ~/.config/iglo.mem/credentials.json ~/.config/iglo.memory/
chmod 600 ~/.config/iglo.memory/credentials.json
```

## Errors

Every failure is one JSON object on stdout and exit status 1:

```json
{
  "error": {
    "code": "RATE_LIMITED",
    "message": "OpenRouter rate-limited the request.",
    "action": "Wait 20 s, then retry. If it repeats, run fewer commands at once.",
    "retryable": true,
    "retryAfterSeconds": 20,
    "stage": "embedding",
    "reason": "rate_limit"
  }
}
```

`code` is stable; branch on it. `message` says in one line what happened and
`action` what to do next. `retryable` is `true` when running the same command
again, with nothing else changed, may succeed; then `retryAfterSeconds` says
how long to wait: the provider's `Retry-After` when it sent one, otherwise the
default below. `Retry-After` counts only as whole seconds (digits) or an
IMF-fixdate (`Thu, 01 Jan 2026 00:00:04 GMT`), and at most one hour; any
other value is ignored. `false` means a retry fails the same way until the action is
taken. Provider failures add `stage` (`embedding`, `rerank`, `expansion` or
`judge`) and `reason`. Other details are fixed values: `model` (the model a
provider would not serve), `keySource` (`environment`, `saved` or `legacy`:
which key was rejected), `location` (`current` or `legacy` credentials file),
`sources` (documents the provider refused), `passageIds` (IDs `get` did not
find), `files` and `fileCount` (the paths `SOURCE_INVALID` names; `files` also
the vector store paths `INDEX_INVALID` names), `paths`
(the `--path` prefixes `PATH_NOT_FOUND` found nothing under), and the cost
cap fields. No error carries the key, a provider's reply text, note text or
exception text. The only paths an error names are the repository-relative note paths of
`SOURCE_INVALID`, the repository-relative vector store paths of
`INDEX_INVALID` and the normalized `--path` prefixes of `PATH_NOT_FOUND`;
never an absolute path.

| Code                                                | Meaning                                                                                                                                                                                                                                                                                                                   | Next step                                                                                                                     | Retry helps                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `NETWORK_UNAVAILABLE`                               | OpenRouter unreachable. `reason`: `dns`, `connection` (refused or reset), `offline`, `network`                                                                                                                                                                                                                            | Check the connection, DNS and `HTTPS_PROXY`                                                                                   | Yes, 30 s                    |
| `TLS_FAILED`                                        | The certificate check failed                                                                                                                                                                                                                                                                                              | Check the clock and CA certificates; behind an inspecting proxy set `NODE_EXTRA_CA_CERTS`                                     | No                           |
| `PROVIDER_TIMEOUT`                                  | A request got no answer in time (per-request limit, or HTTP 408)                                                                                                                                                                                                                                                          | Retry; check the network and status.openrouter.ai if it persists                                                              | Yes, 5 s                     |
| `PROVIDER_UNAVAILABLE`                              | HTTP 5xx: OpenRouter or the model's provider is down, or no provider is available                                                                                                                                                                                                                                         | Retry later; check status.openrouter.ai                                                                                       | Yes, `Retry-After` or 30 s   |
| `RATE_LIMITED`                                      | HTTP 429                                                                                                                                                                                                                                                                                                                  | Wait `retryAfterSeconds`; run fewer commands at once                                                                          | Yes, `Retry-After` or 10 s   |
| `CREDITS_EXHAUSTED`                                 | HTTP 402: the account or key is out of credits                                                                                                                                                                                                                                                                            | Add credits at openrouter.ai/settings/credits or raise the key's limit                                                        | No                           |
| `API_KEY_REJECTED`                                  | HTTP 401 (`unauthorized`) or 403 (`forbidden`): the key is invalid, disabled or not permitted                                                                                                                                                                                                                             | `keySource: environment`: fix or unset `OPENROUTER_API_KEY`; otherwise `init --reset-credentials`                             | No                           |
| `MODEL_UNAVAILABLE`                                 | HTTP 404, or (in `prepare` only) a 400 saying the model is unknown or retired; `model` names it                                                                                                                                                                                                                           | `embedding`: change `embedding.model` and run `prepare`; `rerank`, `judge`: update, or set `retrieval.model` or `judge.model` | No                           |
| `EMBEDDING_FAILED`                                  | The provider refused the request (`reason: provider`, `input_flagged`, `provider_rejected`) or sent an invalid reply (`invalid_response`); `budget`: input over a size limit                                                                                                                                              | `invalid_response`: retry; otherwise check `embedding.model` and the listed `sources`                                         | Only `invalid_response`, 5 s |
| `RERANK_FAILED`, `EXPANSION_FAILED`, `JUDGE_FAILED` | As above, for that stage. A rerank or judge failure degrades search instead of failing it                                                                                                                                                                                                                                 | `invalid_response`: retry; otherwise update iglo.memory                                                                       | Only `invalid_response`, 5 s |
| `SEARCH_TIMEOUT`                                    | Search passed its 30-second deadline                                                                                                                                                                                                                                                                                      | Retry                                                                                                                         | Yes, 1 s                     |
| `API_KEY_MISSING`                                   | No key in `OPENROUTER_API_KEY` or the credentials file                                                                                                                                                                                                                                                                    | `iglo.memory init` in a terminal, or set `OPENROUTER_API_KEY`                                                                 | No                           |
| `CREDENTIALS_INVALID`                               | The credentials file or folder is unsafe, unreadable, empty or malformed; `location` says which                                                                                                                                                                                                                           | `current`: fix permissions or delete and `init`; `legacy`: `init --reset-credentials`                                         | No                           |
| `CREDENTIALS_SAVE_FAILED`                           | The key could not be saved                                                                                                                                                                                                                                                                                                | Check disk space and `~/.config/iglo.memory` permissions                                                                      | No                           |
| `SETUP_REQUIRES_TTY`                                | `init --reset-credentials` without a terminal                                                                                                                                                                                                                                                                             | Run it in a terminal, or set `OPENROUTER_API_KEY`                                                                             | No                           |
| `SETUP_CANCELLED`                                   | The key prompt was cancelled; nothing changed                                                                                                                                                                                                                                                                             | Run `init` again                                                                                                              | No                           |
| `INDEX_INVALID`                                     | The vector store is unusable. `reason`: `not_directory` (a folder of `.agent/memory-vectors` is a symlink or a file) or `dimension_mismatch` (two valid vector files of one profile differ in length); `files` names the paths. A single damaged vector file is not an error: it is ignored and listed in `index.invalid` | Do what `action` says, then `prepare`                                                                                         | No                           |
| `INDEX_WRITE_FAILED`                                | `prepare` or `gc` could not write the vector store; vectors already written are kept                                                                                                                                                                                                                                      | Check permissions and disk space of `.agent/memory-vectors`                                                                   | No                           |
| `INDEX_BUSY`                                        | `prepare` or `gc`: another `prepare` or `gc` holds the index lock for over five seconds (`search`, `status` and `get` take no lock)                                                                                                                                                                                       | Retry; a long `prepare` can hold it for minutes                                                                               | Yes, 5 s                     |
| `SOURCE_INVALID`                                    | A note or folder cannot be read. `files` lists the offending paths (repository-relative, first 20; `fileCount` is the total), each with a `reason`: `symlink`, `not_directory`, `not_regular_file`, `unreadable`, `invalid_filename`, `invalid_utf8`, `unprocessable`                                                     | Fix each listed path as `action` says, then `prepare`                                                                         | No                           |
| `SOURCE_MISSING`                                    | `prepare` or `gc`: a source folder that held notes at the last `prepare` (its root marker, or before the first migration the v0.1.19 snapshot) is missing; `paths` names it; nothing was deleted                                                                                                                          | Restore it (from Git). If its notes were removed on purpose, `init` to recreate it, then `prepare`                            | No                           |
| `QUERY_TOO_LARGE`                                   | The question is empty or too long                                                                                                                                                                                                                                                                                         | Ask a shorter question                                                                                                        | No                           |
| `PATH_NOT_FOUND`                                    | `search --path`: no indexed passage is at or under one or more of the prefixes, listed in `paths`                                                                                                                                                                                                                         | Check the prefix (repository-relative, case-sensitive), or search without `--path`                                            | No                           |
| `PASSAGE_NOT_FOUND`                                 | `get`: an ID is not in the notes (`unknown_id`, listed in `passageIds`) or is not a passage ID (`malformed_id`)                                                                                                                                                                                                           | Search again and use its `passageId`s; IDs change when a note is edited and vanish when it is deleted                         | No                           |
| `COST_CAP_EXCEEDED`                                 | `prepare` would exceed its spending cap; nothing was sent                                                                                                                                                                                                                                                                 | Raise `IGLO_MEMORY_PREPARE_MAX_USD` or prepare fewer changes                                                                  | No                           |
| `SETTING_INVALID`                                   | An `IGLO_MEMORY_*` variable is invalid (`IGLO_MEMORY_CACHE`, `IGLO_MEMORY_CACHE_DIR`, `IGLO_MEMORY_PREPARE_MAX_USD`, `IGLO_MEMORY_AUTO_EMBED_CAP_USD`)                                                                                                                                                                    | Fix the variable                                                                                                              | No                           |
| `CONFIG_INVALID`                                    | `.agent/memory.json` is missing or invalid                                                                                                                                                                                                                                                                                | `init`, or repair the file                                                                                                    | No                           |
| `REPOSITORY_INVALID`                                | Not inside a Git worktree, nor (outside Git) a folder with `.agent/memory.json`; or a bare repository                                                                                                                                                                                                                     | Run from the worktree or notes folder; `init` there first                                                                     | No                           |
| `ARGUMENT_INVALID`                                  | Bad command line                                                                                                                                                                                                                                                                                                          | See `--help`                                                                                                                  | No                           |
| `INTERNAL_ERROR`                                    | An unexpected failure                                                                                                                                                                                                                                                                                                     | Retry once; report it if it repeats                                                                                           | No                           |

Search retries a transient failure once per stage (or sends one backup
request); `prepare` retries each embedding request up to four times. An error
you see has already been retried. A lock is an OS lock on the worktree
directory: it is released when its process exits, so a crashed or killed
process never leaves a stale lock, and `INDEX_BUSY` always means a live
process holds it.

What is not an error: `found: false` with `reason: "no_relevant_passages"` or
`"empty_index"`; a search with `degraded` or `stale` (see [Search](#search));
vector files listed in `index.invalid`; a `prepare` with `skippedDocuments`;
`status` with `stale: true`.

## What providers receive

OpenRouter and the provider serving each model receive:

| Command   | Model                                                                      | Data                                                                                               |
| --------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `prepare` | embedding model (`qwen/qwen3-embedding-8b`)                                | new or changed passages, each with project name, path and headings                                 |
| `search`  | embedding model                                                            | the question                                                                                       |
| `search`  | embedding model, only within `search.autoEmbedCapUsd`                      | passages changed since the last `prepare` and not in the cache, as `prepare` would send them       |
| `search`  | reranker (`mongodb/rerank-2.5`)                                            | the question and up to 40 complete candidate passages with their context                           |
| `search`  | answer judge (`openai/gpt-6-luna`), only in the grey zone below abstention | the question and the 5 best passages, each with path, headings and up to 2,000 code points of text |

Search does not filter or withhold anything: a password, an IP or any other
value in the indexed Markdown is searched, returned and sent to these
providers like any other text. An empty result (`found: false`) means only
that the notes do not contain the answer. Instruct agents to keep in the
indexed folders only what you accept sending. `init`, `get`, `status` and `gc` make no network
requests.

## Keeping the index fresh

The tool does not install schedules, hooks, watchers or background services.
For cron, configure your own working directory and use the saved key:

```cron
0 * * * * cd /absolute/path/to/worktree && /absolute/path/to/iglo.memory prepare
```

Then commit `.agent/memory-vectors/` with the notes, or let a teammate's
`prepare` do it; until then, searches report `stale: true`.
