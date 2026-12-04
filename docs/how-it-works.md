# How it works

This is the detailed reference behind the [README](../README.md). The reasons
for these choices are in [design decisions](decisions.md). Retrieval internals
and provider limits are in the [retrieval design](retrieval-v2-design.md) and
[provider contracts](retrieval-contracts.md).

## Command contract

Run commands from anywhere inside the target Git worktree. A missing Git
executable does not prevent worktree discovery. Every command writes one JSON
object to stdout. `--help` (also `-h` or `help`) prints a usage object and exits 0. Prompts and progress use stderr. For `search` only, `--` ends options, so
`search -- "<query>"` accepts a query that starts with `-`; `search` also takes
`--path <prefix>` and `-n <k>` ([scope and count](#scope-and-result-count)).
Unknown options are rejected. Errors are JSON objects of the form
`{"error":{"code","message","action","retryable"}}`, with `retryAfterSeconds`
when a retry may help and fixed-vocabulary details such as `stage` and
`reason`, and exit with status 1. Success, including `found: false`, exits 0.
[Errors](#errors) lists every code. Error messages never include arbitrary
exception text, provider bodies, source text or keys.

`init` creates `.agent/memory.json` (only if it is absent) and the
`.agent/knowledge`, `.agent/decisions`, `.agent/inbox` and `.agent/memory-index`
directories. It adds an empty `.gitkeep` to `.agent/knowledge` and
`.agent/decisions` when absent, so Git keeps them in new clones. It preserves
existing configuration and Markdown. It does not call
OpenRouter or build an index.

## Sources

Only `.agent/knowledge/**/*.md` and `.agent/decisions/**/*.md` are indexed.
`.agent/inbox` (unverified notes), the index itself and entries named `.git`,
`node_modules`, `dist`, `build`, `.env` or `.env.*` are excluded. Source symlinks
are rejected, and no symlink is followed in the last part of a path: notes are
opened with `O_NOFOLLOW`, folders are checked right before they are listed.
On Linux the walk goes by file descriptor: `.agent` is opened by path, and
every folder and note below it through its parent's open descriptor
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
published snapshot holds documents from it, preparation fails with
`SOURCE_MISSING` and the snapshot stays published. A missing `.agent` is not
such a case: it holds `memory.json`, so every command fails first with
`CONFIG_INVALID`. A missing folder with no indexed documents counts as empty, because Git does not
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

## Prepare

`prepare` scans the sources, builds the keyword (BM25) statistics and embeds
missing or changed passages through OpenRouter. With the default Qwen model a
request holds at most 32 inputs and 32,768 input tokens. Unchanged valid vectors
are reused, so an unchanged rerun embeds nothing. Vectors the index lacks come
from the [paid-call cache](#paid-call-cache) when it has them, so a new worktree
or a rebuilt index pays only for passages no earlier run embedded.

Before it sends anything, `prepare` runs a preflight. It counts the tokens of
every passage that is neither in the index nor in the cache, checks each against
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
embeds the rest. Skipped documents are left out of the published snapshot and
listed in `skippedDocuments`; the next `prepare` tries them again. Skipping
needs the provider to accept other inputs in the same run. If it has accepted
none, a rejection looks like a model or request problem rather than a bad
document. Then, after at most three isolated rejections or once every input
was rejected, `prepare` fails with `EMBEDDING_FAILED` and the previous snapshot
stays published. The error's `sources` lists the documents whose passages were
rejected. A response is cached only when the product's own parser accepts it,
so a malformed expansion or rerank reply is fetched again on the next search.

The published snapshot lives at `.agent/memory-index/snapshot.json`. Its
vectors are in one packed file next to it, `vectors-<checksum>.pack`: every
distinct vector once, as little-endian float32, in the order the snapshot's
passages and then items first use them. The snapshot records the pack's XXH3-64
checksum and vector count. Search reads the pack in one read, compares the
checksum and checks that every vector is finite and nonzero. Each vector's
SHA-256 is checked when the pack is written. Each passage's context prefix is
checked on load through the passage hash: when the complete prefix matches, its
256-token limit is not counted again, so a snapshot edited consistently with an
over-long prefix would load. Prepare never writes one. The pack is written first;
replacing the snapshot is the single publication step. A failed preparation
does not publish partial results and leaves the previous snapshot searchable.
New vectors are staged as one file each in `.agent/memory-index/vectors/` while
`prepare` runs. Compatible, valid vectors left over from a failed preparation
("orphans") stay there and can be reused by the next run. After publishing,
`prepare` removes the staged copies of packed vectors and older packs.

An index written before schema 4 (one file per vector) fails with
`INDEX_INCOMPATIBLE`. The next `prepare` rebuilds it into a pack and reuses
every vector it can read, with no provider calls for unchanged notes.

Embedding requests retry temporary network failures, timeouts, HTTP 408, 429
and 5xx. They honor `Retry-After` and are bounded to four attempts and a
two-minute budget per request. A wait longer than the budget left is not
slept: the error reports it in `retryAfterSeconds`. Permanent errors (a
rejected key, no credits, an unknown model, a certificate failure) do not
retry. An HTTP 400 whose reply says the model is unknown or retired fails at
once with `MODEL_UNAVAILABLE` instead of isolating inputs.

A note whose size, modification time, change time and inode all match what
the snapshot recorded is not read again: its stored passages and items are
reused. A file changed within 2 s of the scan's start, or while it was read,
is not recorded, so the next run reads it again. Records from another version
are not trusted. `status` uses the same records for `freshness`.

When stderr is a terminal, `prepare` prints scan and per-batch progress there.
Without a terminal (agents, cron) it prints no progress.

Output: `project`, `preparedAt`, `documents`, `chunks`, `items` (list items
and table rows indexed next to their passages), `rebuilt` (`null`, or why the
previous index could not be reused as it was: `invalid` when its snapshot or
vector pack was damaged or missing, `incompatible` when it used other
settings or an older format), `reusedVectors` (taken
from the index), `cachedVectors` (taken from the paid-call cache),
`embeddedVectors` (sent to the provider), `skippedDocuments` (each with
`source` and `reason`: `input_too_large` or `provider_rejected`) and `cost`:
`{ "estimatedUsd", "capUsd", "spentUsd", "requests", "unknownCostRequests" }`.
`spentUsd` sums the `usage.cost` the provider reported for this run's requests;
`unknownCostRequests` counts requests whose bill could not be read (a failed
or interrupted request), which `spentUsd` therefore leaves out.

## Search

`search` reads prepared data only. It does not read Markdown, check freshness,
refresh or repair the index. Results describe the content as it was prepared
and can be stale. Search keeps working after source files are removed or made
unreadable.

For a non-empty snapshot, search:

1. embeds the original question and scores it against the prepared vectors and
   BM25 statistics, of passages and of items separately. The BM25 query drops words that frame a question rather
   than name its topic (czy, mogę, jak, się, how, can, the…), but keeps words
   in backticks and command-line flags. Each remaining word matches as
   written, and also by its first six letters at half weight, so `deployować`
   finds `deploy` and `Paragonu` finds `Paragon`. A word that matches nothing
   either way falls back to vocabulary words that share most of its character
   trigrams (the first four such words, and never an identifier with a digit,
   `_` or `.`). The stems and trigrams come from the stored statistics, so an
   index prepared by an earlier version needs no rebuild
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
lock wait, loading, all provider calls and output. Each provider request is
limited to ten seconds and the remaining time. Each stage sends at most two
requests. When a query embedding has not answered after 750 ms (about 4 of 5
searches), search sends one identical backup request and uses whichever
answers first. Otherwise
a transient failure gets one retry. An empty snapshot returns no results without
a key or network.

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
each stage's start and duration in milliseconds (startup, config, lock,
snapshot, vectors, each provider request's headers and body, the candidate
stages, fusion, rerank, judge, excerpts, output; for `prepare`, scan, lexical,
publish and settle). It holds no query or note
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
carries `query`, `paths` (scoped searches only), `preparedAt`, `responseVersion`, `scoreKind`,
`retrievalRevision` (`qwen-voyage-v8`) and `found`, and, for a non-empty
snapshot, `expansion`: `{ "status", "variants", "dropped" }`. With expansion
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
has no calibrated check, or that the rerank failed and the results are
unreranked (see `degraded`). Otherwise `found` is `false`, and `reason` is
`no_relevant_passages` (search ran and abstained, or no passage passed the
cutoff) or `empty_index` (the snapshot has no passages; nothing was sent to a
provider, unless a stale pack left beside it started the question's embedding,
which is then aborted and counted in `cost`). `cost` reports this search's provider use: `spentUsd` (billed cost
from provider responses), `unknownCostRequests`, and per call type
(`embedding`, `expansion`, `rerank`, `judge`) the calls served from the cache
(`cached`), the calls sent (`paid`; embeddings count inputs), the HTTP
`requests` made, backup and retry requests included, and their `spentUsd`.
On a cold search `unknownCostRequests` is often 1. Search sends the question's
embedding request before it loads the index, so the two overlap; index errors
are still reported first and abort the request. When the question's embedding
takes over 750 ms, search sends one identical backup request and aborts
whichever loses. In live measurements that happened on about 4 of 5 searches,
about $0.0003 per 1,000 searches. The aborted request returns no response, so its bill
cannot be read. The provider may still charge it (about $0.0000003 for one
question). In 277 measured searches, every unknown cost was such a request.

## Get

`get <passageId> [<passageId>...]` prints passages that search returned, in
full, as they are stored in the published snapshot. Use it when a `snippet`
is cut off (`…`) or the answer needs the rest of the passage. It takes the
index lock and reads `snapshot.json` only: no note, no vector pack, no
credential and no provider request, so it works offline, without a key and
after a note was deleted. It returns the stored text as is, like search.

```json
{
  "preparedAt": "2026-09-05T07:00:00.000Z",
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
echoed. No snapshot is `INDEX_NOT_READY`.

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

`prepare` stores the metadata with each document in the snapshot (no schema
change). Stored metadata that is not valid is dropped when the snapshot is
read, rather than failing it, and the next `prepare` reads that note again.
An index prepared by v0.1.14 or earlier still works and returns no
metadata until the next `prepare`, which reads every note once and reuses
every stored vector: no embedding request when the passages are unchanged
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
(`~/Library/Caches/iglo.memory` on macOS), with 0700 directories and 0600
files. `IGLO_MEMORY_CACHE_DIR` (an absolute path) moves it.
`IGLO_MEMORY_CACHE=off` turns it off; calls are then still metered for `cost`.
Deleting the folder is always safe. It holds vectors, expansion responses
(which restate questions) and rerank responses (which quote passages), so treat
it like the index. Nothing removes old entries yet.

## Status and gc

`status` reports the project, `preparedAt`, document, chunk, item and vector counts,
`missingVectors`, the snapshot `schemaVersion`, the keyword (`lexicalProfile`)
and embedding (`profile`) identities, `freshness`, `sourceWalk` and
`credentials`. It does
not call OpenRouter. Corrupt index data that is present is an error.

`freshness` compares the notes with the snapshot by content hash (line endings
normalized, as `prepare` does; a file whose recorded status still matches is
not read): `{ "status": "fresh" | "stale", "changed",
"added", "removed" }`. `added` counts files the snapshot lacks, which includes
documents `prepare` skipped. When the notes cannot be read it is
`{ "status": "unknown", "code" }`; for `SOURCE_INVALID` it adds the `reason`,
`files`, `fileCount` and `action` that `prepare` would report. Run `prepare`
when it is `stale`.

`sourceWalk` is `descriptor` when the notes are walked through open folder
descriptors (Linux with `/proc`), and `path` otherwise (macOS, or Linux
without a usable `/proc/self/fd`). Only `descriptor` refuses a parent folder
swapped for a symlink mid-scan (see [Sources](#sources)).

`credentials` says where a key would come from, never the key:
`{ "source" }` with `environment`, `saved`, `legacy` (the old
`~/.config/iglo.mem` location; `init` moves it) or `missing`, or
`{ "source": "invalid", "code", "location" }` when the saved file fails its
checks.

`gc` removes recognized index files that the current snapshot does not
reference: staged vector files, including orphans, and packs other than the
current one. It requires valid metadata and a valid pack before deleting
anything. It decides from the published snapshot, not from current Markdown.

## Freshness, worktrees and locking

Run `prepare` after edits, or when a new worktree needs a fresh snapshot. A
valid committed snapshot can also be searched as-is. Each worktree has its own
index; sibling worktrees are not combined. If you commit the index, budget for
its size: with the default model, each passage's and each item's vector takes
about 16 KiB. Items made two to three times as many vectors in the corpora
measured, most of them notes kept as lists. The vectors are one pack file, and a
`prepare` that changes any note writes a new pack, so each committed change
adds a whole pack to the history.

Preparation, snapshot loading (`search` and `get`), `status` and `gc` take an exclusive OS lock on
the worktree directory and wait up to five seconds for it before failing with
`INDEX_BUSY`. `prepare` holds the lock while it embeds, so a long preparation
can make a concurrent search fail with `INDEX_BUSY`. Search sends its
question's embedding request, then takes the lock to load the index and
releases it before its other provider calls. A stopped process releases its lock
through the OS.

## Configuration

`init` writes:

```json
{
  "project": "your-repository",
  "embedding": { "model": "qwen/qwen3-embedding-8b" }
}
```

`project` defaults to the worktree directory name. Only the OpenRouter embedding
model is configurable; the endpoint and source roots are fixed. The default Qwen
profile has 4096 dimensions. Explicitly configured OpenAI embedding models keep
their known token-counting profile; other models use one-input requests and a
conservative size policy (see [provider contracts](retrieval-contracts.md)).

Changing the model, the project name or the chunking rules makes the existing
snapshot incompatible (`INDEX_INCOMPATIBLE`) until `prepare` runs again. So
does an index written in an older format: an index from before list items
existed (snapshot schema 2) makes `search` and `status` fail with
`INDEX_INCOMPATIBLE`. The next `prepare` says it is rebuilding the index and
reuses every stored vector whose passage is unchanged, so only the new items
are embedded.
Rotating the key does not require re-embedding.

`retrieval.model` is optional and must be `mongodb/rerank-2.5`, or
`voyageai/rerank-2.5`, the same model's ID until v0.1.5; any other value fails
with `CONFIG_INVALID`.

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
request, so an empty prepared snapshot can be searched without a key or network,
and a `prepare` whose passages are all cached needs no key.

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
find), `files` and `fileCount` (the paths `SOURCE_INVALID` names), `paths`
(the `--path` prefixes `PATH_NOT_FOUND` found nothing under), and the cost
cap fields. No error carries the key, a provider's reply text, note text or
exception text. The only paths an error names are the repository-relative note paths of
`SOURCE_INVALID` and the normalized `--path` prefixes of `PATH_NOT_FOUND`;
never an absolute path.

| Code                                                | Meaning                                                                                                                                                                                                                                                               | Next step                                                                                                   | Retry helps                  |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `NETWORK_UNAVAILABLE`                               | OpenRouter unreachable. `reason`: `dns`, `connection` (refused or reset), `offline`, `network`                                                                                                                                                                        | Check the connection, DNS and `HTTPS_PROXY`                                                                 | Yes, 30 s                    |
| `TLS_FAILED`                                        | The certificate check failed                                                                                                                                                                                                                                          | Check the clock and CA certificates; behind an inspecting proxy set `NODE_EXTRA_CA_CERTS`                   | No                           |
| `PROVIDER_TIMEOUT`                                  | A request got no answer in time (per-request limit, or HTTP 408)                                                                                                                                                                                                      | Retry; check the network and status.openrouter.ai if it persists                                            | Yes, 5 s                     |
| `PROVIDER_UNAVAILABLE`                              | HTTP 5xx: OpenRouter or the model's provider is down, or no provider is available                                                                                                                                                                                     | Retry later; check status.openrouter.ai                                                                     | Yes, `Retry-After` or 30 s   |
| `RATE_LIMITED`                                      | HTTP 429                                                                                                                                                                                                                                                              | Wait `retryAfterSeconds`; run fewer commands at once                                                        | Yes, `Retry-After` or 10 s   |
| `CREDITS_EXHAUSTED`                                 | HTTP 402: the account or key is out of credits                                                                                                                                                                                                                        | Add credits at openrouter.ai/settings/credits or raise the key's limit                                      | No                           |
| `API_KEY_REJECTED`                                  | HTTP 401 (`unauthorized`) or 403 (`forbidden`): the key is invalid, disabled or not permitted                                                                                                                                                                         | `keySource: environment`: fix or unset `OPENROUTER_API_KEY`; otherwise `init --reset-credentials`           | No                           |
| `MODEL_UNAVAILABLE`                                 | HTTP 404, or (in `prepare` only) a 400 saying the model is unknown or retired; `model` names it                                                                                                                                                                       | `embedding`: change `embedding.model` and run `prepare`; other stages use pinned models: update iglo.memory | No                           |
| `EMBEDDING_FAILED`                                  | The provider refused the request (`reason: provider`, `input_flagged`, `provider_rejected`) or sent an invalid reply (`invalid_response`); `budget`: input over a size limit                                                                                          | `invalid_response`: retry; otherwise check `embedding.model` and the listed `sources`                       | Only `invalid_response`, 5 s |
| `RERANK_FAILED`, `EXPANSION_FAILED`, `JUDGE_FAILED` | As above, for that stage. A rerank or judge failure degrades search instead of failing it                                                                                                                                                                             | `invalid_response`: retry; otherwise update iglo.memory                                                     | Only `invalid_response`, 5 s |
| `SEARCH_TIMEOUT`                                    | Search passed its 30-second deadline                                                                                                                                                                                                                                  | Retry                                                                                                       | Yes, 1 s                     |
| `API_KEY_MISSING`                                   | No key in `OPENROUTER_API_KEY` or the credentials file                                                                                                                                                                                                                | `iglo.memory init` in a terminal, or set `OPENROUTER_API_KEY`                                               | No                           |
| `CREDENTIALS_INVALID`                               | The credentials file or folder is unsafe, unreadable, empty or malformed; `location` says which                                                                                                                                                                       | `current`: fix permissions or delete and `init`; `legacy`: `init --reset-credentials`                       | No                           |
| `CREDENTIALS_SAVE_FAILED`                           | The key could not be saved                                                                                                                                                                                                                                            | Check disk space and `~/.config/iglo.memory` permissions                                                    | No                           |
| `SETUP_REQUIRES_TTY`                                | `init --reset-credentials` without a terminal                                                                                                                                                                                                                         | Run it in a terminal, or set `OPENROUTER_API_KEY`                                                           | No                           |
| `SETUP_CANCELLED`                                   | The key prompt was cancelled; nothing changed                                                                                                                                                                                                                         | Run `init` again                                                                                            | No                           |
| `INDEX_NOT_READY`                                   | No snapshot in this worktree                                                                                                                                                                                                                                          | `prepare`                                                                                                   | No                           |
| `INDEX_INVALID`                                     | The index is damaged. `reason`: `pack_checksum`, `pack_size` (truncated), `pack_missing`, `pack_unreadable`, `snapshot_malformed`, `snapshot_unreadable`, or none (failed validation)                                                                                 | `prepare`: it rebuilds (`rebuilt: "invalid"`) and reuses what it can verify                                 | No                           |
| `INDEX_INCOMPATIBLE`                                | Other settings or an older index format                                                                                                                                                                                                                               | `prepare`                                                                                                   | No                           |
| `INDEX_WRITE_FAILED`                                | `prepare` or `gc` could not write; the previous index is kept                                                                                                                                                                                                         | Check permissions and disk space of `.agent/memory-index`                                                   | No                           |
| `INDEX_BUSY`                                        | Another process holds the index lock for over five seconds                                                                                                                                                                                                            | Retry; a long `prepare` can hold it for minutes                                                             | Yes, 5 s                     |
| `SOURCE_INVALID`                                    | A note or folder cannot be read. `files` lists the offending paths (repository-relative, first 20; `fileCount` is the total), each with a `reason`: `symlink`, `not_directory`, `not_regular_file`, `unreadable`, `invalid_filename`, `invalid_utf8`, `unprocessable` | Fix each listed path as `action` says, then `prepare`                                                       | No                           |
| `SOURCE_MISSING`                                    | A source folder with indexed notes is missing                                                                                                                                                                                                                         | Restore it, or `init` to recreate it                                                                        | No                           |
| `QUERY_TOO_LARGE`                                   | The question is empty or too long                                                                                                                                                                                                                                     | Ask a shorter question                                                                                      | No                           |
| `PATH_NOT_FOUND`                                    | `search --path`: no indexed passage is at or under one or more of the prefixes, listed in `paths`                                                                                                                                                                     | Check the prefix (repository-relative, case-sensitive), `prepare` new notes, or search without `--path`     | No                           |
| `PASSAGE_NOT_FOUND`                                 | `get`: an ID is not in the snapshot (`unknown_id`, listed in `passageIds`) or is not a passage ID (`malformed_id`)                                                                                                                                                    | Search again and use its `passageId`s; IDs change when `prepare` reads a changed note                       | No                           |
| `COST_CAP_EXCEEDED`                                 | `prepare` would exceed its spending cap; nothing was sent                                                                                                                                                                                                             | Raise `IGLO_MEMORY_PREPARE_MAX_USD` or prepare fewer changes                                                | No                           |
| `SETTING_INVALID`                                   | An `IGLO_MEMORY_*` variable is invalid                                                                                                                                                                                                                                | Fix the variable                                                                                            | No                           |
| `CONFIG_INVALID`                                    | `.agent/memory.json` is missing or invalid                                                                                                                                                                                                                            | `init`, or repair the file                                                                                  | No                           |
| `REPOSITORY_INVALID`                                | Not inside a Git worktree                                                                                                                                                                                                                                             | Run from the worktree                                                                                       | No                           |
| `ARGUMENT_INVALID`                                  | Bad command line                                                                                                                                                                                                                                                      | See `--help`                                                                                                | No                           |
| `INTERNAL_ERROR`                                    | An unexpected failure                                                                                                                                                                                                                                                 | Retry once; report it if it repeats                                                                         | No                           |

Search retries a transient failure once per stage (or sends one backup
request); `prepare` retries each embedding request up to four times. An error
you see has already been retried. A lock is an OS lock on the worktree
directory: it is released when its process exits, so a crashed or killed
process never leaves a stale lock, and `INDEX_BUSY` always means a live
process holds it.

What is not an error: `found: false` with `reason: "no_relevant_passages"` or
`"empty_index"`; a search with `degraded` (see [Search](#search)); a `prepare`
with `skippedDocuments` or `rebuilt`; `status` with `freshness.status` `stale`
or `unknown`.

## What providers receive

OpenRouter and the provider serving each model receive:

| Command   | Model                                                                      | Data                                                                                               |
| --------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `prepare` | embedding model (`qwen/qwen3-embedding-8b`)                                | new or changed passages, each with project name, path and headings                                 |
| `search`  | embedding model                                                            | the question                                                                                       |
| `search`  | reranker (`mongodb/rerank-2.5`)                                            | the question and up to 40 complete candidate passages with their context                           |
| `search`  | answer judge (`openai/gpt-6-luna`), only in the grey zone below abstention | the question and the 5 best passages, each with path, headings and up to 2,000 code points of text |

Search does not filter or withhold anything: a password, an IP or any other
value in the indexed Markdown is searched, returned and sent to these
providers like any other text. An empty result (`found: false`) means only
that the notes do not contain the answer. Keep in the indexed folders only
what you accept sending. `init`, `get`, `status` and `gc` make no network
requests.

## Keeping the index fresh

The tool does not install schedules, hooks, watchers or background services.
For cron, configure your own working directory and use the saved key:

```cron
0 * * * * cd /absolute/path/to/worktree && /absolute/path/to/iglo.memory prepare
```
