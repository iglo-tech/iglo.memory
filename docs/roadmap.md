# Roadmap candidates

Researched 2026-11-30. This is a list of candidates for the maintainers to choose
from. **None of it is committed or scheduled work.** iglo.memory is modeled on
[QMD](https://github.com/tobi/qmd), so QMD is the primary upstream reviewed here.
The list collects three inputs:

- upstream QMD changes since the pinned comparator commit `dbfd0b4`;
- features of comparable repo-local and agent-memory search tools;
- an audit of this repository at `a68a44d` (after the `iglo.memory` rename),
  re-checked at `16cbe17` (after the provenance notes).

**How to read it.** The [ranked summary](#ranked-summary) lists every item.
The sections below it give each item's details: **What**, **Why** (user value or
the [PRD](../PRD.md) principle it serves), **Effort** (S under a day, M a few days,
L a week or more) and **Source**. `file:line` sources refer to `16cbe17`. Items
marked _needs decision_ conflict with a PRD rule or an accepted design decision
and need the owner to amend it first. Anything inferred rather than verified is
labelled. Work already in open PRs is excluded: release binaries, the installer
and `--version` ([#6](https://github.com/iglo-tech/iglo.memory/pull/6)). The
provenance notes ([#7](https://github.com/iglo-tech/iglo.memory/pull/7)) are
merged and are cited below where they bear on an item.

**Status, 2026-12-04.** [#10] (MIT license) and [#11] to [#14] are merged. The
last four resolve A1, U2, U3, U4, U6, U7 and U9–U13; each resolved item has a
dated **Status** line that cites its PR. After the fresh evaluation ([#15]), U8 was raised to P1 and U15 was added;
U14 came from the U7 measurement. U8 ([#20]), U15 ([#21]) and U14 ([#23]) are
now done, and the third held-out evaluation passed ([#22]). U1 stays open for
its remaining release checks. U16 is new: it holds what U14 left open. U17 (done), U18 (done), U21 (done) and U22 (done) come from dog-fooding on
Polish notes: search abstained on answerable questions. U23 (done) tested the
lexical overrides of abstention that other tools use; none passes. U18 then
indexed list items and table rows next to their passages; it fixed no empty
answer. U24 (done) adds that answer judge in the grey zone below abstention,
which answers 10 of the 12 remaining empties without new leaks. U16 (done)
packs the vectors into one file and overlaps the question's embedding with
loading; ranking is unchanged. U25 (done) gives every failure a stable code,
an action and a retry verdict, and degrades search instead of failing it when
the rerank fails; M1 (done) ships the agent skill file it documents. M2
(done) adds `get`, M3 (done) returns frontmatter metadata with results, and
M4 (done) scopes search to a path prefix with an optional result count. U26
(done) walks the source folders by file descriptor on Linux. U19 (paid-call cache, cost
preflight and billed-cost reporting) is done in [#26] and [#27]. U20 turned
query expansion off: no measured set gained from it, and the pinned rerank
model stays.
N1–N7 (2026-12-10) are for after 1.0.0. They come from a comparison with
Memorilla and a literature review; [After 1.0.0](#after-100) summarizes them
and [their specifications](roadmap-after-1.0.md) give the evidence, design and
gates. The owner decided the open questions of N4, N6 and N7 on 2026-12-22
([decision](decisions.md#after-100-n4-n6-and-n7-2026-12-22)): N4 is approved
if N3 shows the gap, N7 is approved, and N6 is not planned now. The items
other than N1–N7 are unchanged proposals. Their **What**, **Why** and **Source** text
records the repository at `16cbe17`; where it no longer holds, the item says so.

## Ranked summary

| Rank | ID  | Item                                                                    | Priority  | Effort | Status                                                 |
| ---: | --- | ----------------------------------------------------------------------- | --------- | ------ | ------------------------------------------------------ |
|    1 | U1  | Decide the release status of retrieval v2 before shipping binaries      | P1        | M      | Open: evaluation `PASS` ([#22]); release checks remain |
|    2 | U2  | Disclose that search sends stored passages to the reranker              | P1        | S      | Done ([#11])                                           |
|    3 | U3  | Stop YAML frontmatter from being chunked as a heading                   | P1        | S–M    | Done ([#12])                                           |
|    4 | U4  | Reconcile README, decisions and PRD with the shipped v2 pipeline        | P1        | M      | Done ([#11])                                           |
|    5 | U8  | Decide how to handle an expansion that fails literal validation         | P1        | M      | Done ([#20])                                           |
|    6 | U15 | Decide what search returns for questions the notes cannot answer        | P1        | M      | Done ([#21])                                           |
|    7 | U17 | Recalibrate abstention for recall on short Polish note queries          | P1        | S–M    | Done ([#28])                                           |
|    8 | U19 | Cache every paid call; preflight cost; report billed cost               | P1        | M      | Done ([#26], [#27])                                    |
|    9 | U20 | Replace the deprecated expansion model                                  | P1        | M      | Done: expansion off                                    |
|   10 | U21 | Stop abstaining on open questions whose topic is the answer             | P1        | S      | Done (v0.1.5)                                          |
|   11 | U22 | Stop abstaining on permission and how-to questions                      | P1        | S      | Done                                                   |
|   12 | U23 | Let Polish words find their notes; test lexical overrides of abstention | P1        | S–M    | Done: lexical leg; no override passes                  |
|   13 | U24 | Ask a model whether the notes answer when search would abstain          | P1        | M      | Done: 10 of 12 empties answered; no new leaks          |
|   14 | U25 | Clear, actionable failures instead of crashes or silent results         | P1        | M      | Done: codes, actions, retry verdicts; degraded search  |
|   15 | U14 | Investigate search latency at 4096 dimensions                           | P2        | S      | Done ([#23]); remainder is U16                         |
|   16 | U18 | Keep unrelated bullets out of one passage in flat note lists            | P2        | M      | Done: items rank; abstention unchanged                 |
|   17 | M1  | Ship an agent usage guide and skill file, including folder roles        | P2        | S      | Done: `docs/agent-skill/iglo-memory/SKILL.md`          |
|   18 | M2  | `get <passageId>` returns the full prepared passage                     | P2        | M      | Done: `get`, several IDs per call                      |
|   19 | U5  | Name the offending file in `SOURCE_INVALID`                             | P2        | S      | Done: `files` with path and reason                     |
|   20 | A1  | Fail `prepare` when a source root is missing                            | P2        | S      | Done ([#13])                                           |
|   21 | U12 | Remove or validate the half-implemented `retrieval.model` setting       | P2        | S      | Done ([#14])                                           |
|   22 | U6  | Add `--help`, and accept queries that start with `-`                    | P2        | S      | Done ([#13])                                           |
|   23 | U7  | Re-measure search performance at 4096 dimensions on the product path    | P2        | S–M    | Done ([#14])                                           |
|   24 | M3  | Return read-only frontmatter metadata with results                      | P2        | M      | Done: `metadata` on results and `get`; no filter       |
|   25 | U9  | Remove dead ranking code, unused exports and duplicate helpers          | P3        | S      | Done ([#14])                                           |
|   26 | U10 | Remove or populate the stray tracked `.agent/memory.json`               | P3        | S      | Done ([#14])                                           |
|   27 | U11 | Report preparation progress on stderr                                   | P3        | S      | Done ([#13])                                           |
|   28 | U13 | Replace the dynamic import in `scripts/benchmark-cli.ts`                | P3        | S      | Done ([#14])                                           |
|   29 | U16 | Make cold search faster (packed vector file, overlapped loading)        | P3        | M–L    | Done: cold 10k p50 6.4 → 1.5 s; ranking unchanged      |
|   30 | A2  | Skip expansion when the lexical signal is already strong                | P3        | M–L    | Proposal                                               |
|   31 | A3  | Skip re-reading unchanged files during `prepare` (mtime and size)       | P3        | M      | Done: no-change 10k prepare 5.8 → 3.8 s                |
|   32 | M4  | Scope search to a path prefix, with an optional result count            | P3        | S–M    | Done: `--path`, `-n`; unscoped output unchanged        |
|   33 | M5  | Find near-duplicates of a file, to support promotion out of the inbox   | P3        | M      | Proposal                                               |
|   34 | M6  | Return folder context from index files                                  | P3        | M      | Evaluated, not built: corpora lack them; ranking worse |
|   35 | U26 | Walk source folders by file descriptor, so a swapped parent is refused  | P3        | S–M    | Done: Linux; macOS keeps last-part checks              |
|   36 | N1  | End-to-end answer evaluation with four baselines                        | After 1.0 | M      | Proposal                                               |
|   37 | N2  | Automatic answer scoring against a reference                            | After 1.0 | S–M    | Built; awaiting calibration by two people              |
|   38 | N3  | Synthetic question sets: multi-fact, implicit and near-miss             | After 1.0 | M      | Proposal                                               |
|   39 | N4  | Compound questions: rerank per part, cover every part                   | After 1.0 | M      | Approved, conditional: build only if N3 shows the gap  |
|   40 | N5  | Scaling profile of startup and search                                   | After 1.0 | S      | Proposal                                               |
|   41 | N6  | A lower-trust session source next to the agent's notes                  | After 1.0 | M      | Not now: reconsider after N1 and N3 results            |
|   42 | N7  | A usage signal so agents can prune and merge their notes                | After 1.0 | S–M    | Approved; not built                                    |

## Adopt from upstream

QMD moved from the pin `dbfd0b4` (2026-08-18) to `8be0c42` (2026-11-20): 141
commits and one release,
[v2.9.0](https://github.com/tobi/qmd/releases/tag/v2.9.0). Most of the changes
concern SQLite, MCP and local models, which this project rejects (see
[Considered and rejected](#considered-and-rejected)).

### A1. Fail `prepare` when a source root is missing — P2

- **What:** When `.agent/knowledge` or `.agent/decisions` is missing, `prepare`
  fails and keeps the previous snapshot. `init` creates both folders, so a
  missing one is never the intended state. An existing empty folder still
  publishes zero documents from it. Today a missing root is skipped, and the next
  snapshot silently drops all of its documents. Do not add an override:
  acknowledging the loss would need a new flag, and the PRD's command and flag
  list is strict (`PRD.md:418-426`).
- **Why:** A sparse checkout, a mistaken rename or a half-finished branch switch
  can wipe search results without any error. Agents then get confident empty
  answers. This protects PRD principle 1: Markdown is the source of truth, but
  only once it is actually present.
- **Effort:** S. The check is local to `scanSources`, plus a test. Choosing the
  error code (`SOURCE_INVALID` or a new one) is part of the work.
- **Source:** `src/chunks.ts:283-284` (the `exists()` guard), `src/init.ts:26`
  (`init` creates the folders). Upstream: QMD issue
  [#989](https://github.com/tobi/qmd/issues/989) reported that `qmd update`
  deactivated every document when a collection root was missing. The fix
  [20fa36e](https://github.com/tobi/qmd/commit/20fa36e42bd0f0aa870b9d2aafb1107a51e03cdd)
  reached `main` as a cherry-pick in PR
  [#1024](https://github.com/tobi/qmd/pull/1024); the original PR
  [#990](https://github.com/tobi/qmd/pull/990) was closed unmerged. In QMD a
  missing root leaves the index unchanged and the CLI warns, while an existing
  empty folder still deactivates its documents. This proposal is stricter than
  QMD: it fails instead of warning, because `prepare` runs unattended from cron.
- **Status:** Done 2026-12-03 in [#13], narrower than proposed above. Git
  does not keep empty folders, so a missing root can be the intended state in a
  fresh clone or worktree. `prepare` fails with a new code, `SOURCE_MISSING`,
  only when the published snapshot holds documents under the missing root, and
  keeps that snapshot. Otherwise a missing root counts as empty. `init` now adds
  an empty `.gitkeep` to both folders.

### A2. Skip expansion when the lexical signal is already strong — P3

- **What:** Evaluate a QMD-style shortcut that skips LLM expansion, and possibly
  its extra embeddings, when original-query BM25 already has a decisive top hit.
- **Why:** Search is much slower than the v1 baseline: median 5.53 s against
  0.55 s (about 10×), and p95 13.53 s against 0.71 s (about 19×). Every expansion call also costs money, and some
  bills are unknown. Exact-identifier queries are the main agent use case named
  in PRD §10.
- **Effort:** M–L. The code change is small, but it changes ranking, so it needs
  fresh held-out evidence under the project's own evaluation rules.
- **Source:** `docs/evaluation/retrieval-v2-heldout.md:13-14` (latency) and `:56-57`
  (QMD used its strong-BM25 shortcut on 3 of 50 held-out queries).
  `docs/evaluation/README.md` covers the re-evaluation rules.

### A3. Skip re-reading unchanged files during `prepare` — P3

- **What:** Record each source's size and mtime in the snapshot. Skip reading and
  re-tokenizing a file whose size and mtime are unchanged, and trust that record
  only while its content hash still validates.
- **Why:** Every `prepare`, including cron runs with no edits, reads, decodes,
  chunks and token-counts every source file. Content hashing already avoids
  repeat API calls, so this saves local CPU only. _Unverified:_ no measurement
  shows this cost matters at the PRD's 10,000-chunk scale. Measure first.
- **Effort:** M. It adds snapshot schema fields and tricky invalidation (files
  modified during the scan, clock skew), and it must keep the lossless coverage
  checks intact.
- **Source:** `src/chunks.ts:271-277` (unconditional read and chunk). Upstream:
  [21a0b28](https://github.com/tobi/qmd/commit/21a0b289779e62558bf5c2bc70c693852cc004de)
  (mtime and size fast path, merged in PR
  [#1021](https://github.com/tobi/qmd/pull/1021)).
- **Status:** Done 2026-12-04. Each source records size, modification and
  change time and inode; a file whose four values match is not read, and
  its stored passages and items are reused. Times within 2 s of the scan's
  start (by the earlier of the wall clock and the file system's clock) are
  not recorded, nor are files that changed while being read, so such a file
  is read again next time. Another build's records are not trusted. At
  10,003 passages (1,461 files, warm cache) the scan fell from 1.9 s to
  22 ms and a no-change `prepare` from 5.8 to 3.8 s, with no provider
  request either way. The rest is the lexical rebuild (1.2 s) and
  publication, which rewrites the 480 MB pack (1.6 s): a candidate for a
  later item. See [decisions](decisions.md#skip-re-reading-unchanged-files-2026-12-04).

### Already covered here (no action)

- **Duplicate expansions.** QMD now drops repeated expansion lines
  ([42fb497](https://github.com/tobi/qmd/commit/42fb497c26ffc079a44ea5738fe76ad887201259)).
  Variants are already deduplicated per channel here: `src/expansion.ts:178`.
- **Quoted hyphenated terms** returned zero rows in QMD
  ([8db1821](https://github.com/tobi/qmd/commit/8db18218a391381643448110e2ce21b1119881d7)).
  There is no query syntax here. The tokenizer keeps whole identifiers and adds
  their separator parts: `src/lexical.ts:19-34`.
- **Model-specific chunk tokenization**
  ([143176f](https://github.com/tobi/qmd/commit/143176f8ae0b99628c5f412d74206d6b8ace81df)).
  The configured model is already passed to chunking: `src/prepare.ts:30`.
- **Embedding-space identity**
  ([8631f68](https://github.com/tobi/qmd/commit/8631f687b3d0b9b83d3b490d60ed85b67989230b)).
  It is already bound into the profile hash: `src/store.ts:49-64`.
- **Deterministic tie-breaks.** Ties are already ordered by source, offsets and
  passage ID: `src/search.ts:20-27`.

## Missing functionality

Compared tools:

- [QMD](https://github.com/tobi/qmd);
- [memsearch](https://github.com/zilliztech/memsearch);
- [thr](https://github.com/Chadi00/thr);
- [basic-memory](https://github.com/basicmachines-co/basic-memory);
- [ck](https://github.com/BeaconBay/ck);
- [mgrep](https://github.com/mixedbread-ai/mgrep).

Folder conventions come from the
[potomak gist](https://gist.github.com/potomak/ce2dfa068750fff04dd55b0609f77764)
and [agentic-kb](https://wlfghdr.github.io/agentic-kb/). Feature claims come from
each project's README or docs. None of these tools was run.

### M1. Ship an agent usage guide and skill file — P2

- **What:** Add a documentation-only `SKILL.md` or `AGENTS.md` snippet that users
  can copy. It should cover:
  - when to run `search` and how to read `results`;
  - when to run `prepare`;
  - how to act on each error code;
  - that `.agent/inbox` holds unverified notes and `knowledge`/`decisions` hold
    canonical ones, and how a human or agent promotes a note between them.

  Do not add an installer that writes into `~/.claude` or other agent configs.

- **Why:** Agents are the target user (PRD §1), but the README is written for
  humans. The PRD defines folder roles but leaves the promotion workflow to
  people. Comparable tools ship this guidance.
- **Effort:** S. It is documentation only, with a `skills/` entry or README
  section. It ranks below U4 because a guide written on top of wrong defaults,
  ranking and error codes would repeat them. The planned end-user README rewrite
  overlaps this item and U4, so they can be done together.
- **Source:**
  - `PRD.md:9`, `:65`, `:104`.
  - thr [Agents](https://github.com/Chadi00/thr#agents) (`thr setup claude-code`).
  - mgrep
    [Using it with Coding Agents](https://github.com/mixedbread-ai/mgrep#using-it-with-coding-agents).
  - agentic-kb
    [REFERENCE.md](https://github.com/wlfghdr/agentic-kb/blob/main/docs/REFERENCE.md)
    (review and promote workflow).
- **Status:** Done 2026-12-04, with U25.
  [`docs/agent-skill/iglo-memory/SKILL.md`](agent-skill/iglo-memory/SKILL.md)
  is a skill to copy into an agent's skills folder. It covers `init`,
  `prepare`, `search` and `status`; reading `found`, `confidence`, `judge`,
  `degraded` and `freshness`; what to do for every error code; and the folder
  roles, including promotion out of `inbox`. No installer writes it anywhere.
  A test keeps its code list in step with `src/errors.ts`.

### M2. `get <passageId>` returns the full prepared passage — P2

- **What:** A read-only command that prints the stored passage text and
  coordinates for a `passageId` from the last snapshot. Search already returns
  `passageId`. It makes no API calls and reads no source files.
- **Why:** Snippets are capped at 400 code points, and the design itself notes
  that "a useful full passage can lose decisive conditions in the displayed
  window". Reading the source file instead can be stale. Snapshot text keeps the
  "search without source access" guarantee.
- **Effort:** M. It adds a command, a lock-protected snapshot read, tests, and a
  PRD amendment (§12 says "Only the following commands exist").
- **Source:**
  - `docs/retrieval-v2-design.md:73`, `src/search.ts:281`, `PRD.md:399`, `:418`.
  - memsearch
    [`expand`](https://github.com/zilliztech/memsearch/blob/main/docs/cli.md#memsearch-expand).
  - QMD [`get` and `multi-get`](https://github.com/tobi/qmd#quick-start).
- **Status:** Done 2026-12-04. `iglo.memory get <passageId>...` prints each
  passage's stored text, `source`, `headings` and line and character span from
  the published snapshot, under the index lock. It reads no note, vector or key
  and makes no request. Only passage IDs, which search returns, are accepted.
  An unknown or malformed ID, including one from before a `prepare` that
  changed the note, is `PASSAGE_NOT_FOUND`. See
  [decisions](decisions.md#get-returns-the-stored-passage-2026-12-04).

### M3. Return read-only frontmatter metadata with results — P2

- **What:** Builds on U3. Parse YAML frontmatter during `prepare` and store it
  per document. Return a small `metadata` object, such as `status` or `date`,
  with each result. Do not filter on it yet.
- **Why:** Knowledge and decision conventions track status and maturity
  (accepted or superseded, raw or durable). An agent should not cite a
  superseded decision as current. Exposing the metadata without a filter keeps
  one search workflow.
- **Effort:** M. It touches snapshot schema, chunking and the response shape.
  The response is versioned through `responseVersion`.
- **Source:**
  - QMD [Metadata Filtering](https://github.com/tobi/qmd#metadata-filtering) and
    [6f423b2](https://github.com/tobi/qmd/commit/6f423b2d6b577a052bd27cacf7f57fd99ade488b).
  - basic-memory
    [metadata-search.md](https://github.com/basicmachines-co/basic-memory/blob/main/docs/metadata-search.md).
  - agentic-kb [REFERENCE.md](https://github.com/wlfghdr/agentic-kb/blob/main/docs/REFERENCE.md)
    (`Status`, `Maturity`).
- **Status:** Done 2026-12-04. `prepare` reads a flat, bounded subset of the
  frontmatter (scalars and lists of scalars) into `metadata`, stored per
  document; search results and `get` passages carry it when a note has any.
  Nothing filters or reranks on it, and `responseVersion` stays 2. The first
  `prepare` after the upgrade reads every note once and re-embeds nothing. See
  [decisions](decisions.md#frontmatter-metadata-2026-12-04).

### M4. Scope search to a path prefix, with an optional result count — P3

- **What:** Add an optional `--path <prefix>` filter, for example
  `.agent/decisions/`, and possibly `-n <k>` with a maximum of 8. Both would be
  parameters of the same pipeline, not new modes.
- **Why:** Agents often want "decisions only". _Inference:_ filtering after
  fusion could under-fill results, so filtering needs to happen before
  candidate selection, as QMD learned
  ([ba2a2db](https://github.com/tobi/qmd/commit/ba2a2db2fb0d0904c51c7af6d9767a7d99d70621)).
- **Effort:** S–M. The arguments and filter are simple. The PRD fixes the top 8
  and one workflow (`PRD.md:31`, `:339`).
- **Source:** QMD [Options](https://github.com/tobi/qmd#options) (`-c`, `-n`).
  memsearch [cli.md](https://github.com/zilliztech/memsearch/blob/main/docs/cli.md)
  (`--top-k`).
- **Status:** Done 2026-12-04. `search --path <prefix>` (repeatable,
  repository-relative) filters every candidate list before its top-40 cut, so
  the reranker, abstention and the judge see only passages in scope. A prefix
  with no indexed passage is `PATH_NOT_FOUND`. `-n <k>` (`--limit`, 1 to 8)
  only cuts the returned list. Unscoped searches send the same requests and
  print the same output. See
  [decisions](decisions.md#scope-search-to-a-path-prefix-2026-12-04).

### M5. Find near-duplicates of a file — P3, _needs decision_

- **What:** A read-only query by example. It returns existing knowledge passages
  similar to a given inbox file, so whoever promotes the note can merge instead
  of duplicating. The tool would not decide anything.
- **Why:** It supports the inbox-to-knowledge flow without breaking PRD
  principle 10 or the rule that the tool does not decide what becomes knowledge
  (`PRD.md:65`). _Inference:_ no user has asked for this.
- **Effort:** M. It needs a document-embedding call at query time, which PRD
  principle 7 currently reserves for `prepare`.
- **Source:** basic-memory
  [similar notes on write](https://github.com/basicmachines-co/basic-memory/blob/main/docs/semantic-search.md#similar-notes-on-write)
  (it writes into the note; only the read-only form fits here).

### M6. Return folder context from index files — P3

- **What:** When a folder's `README.md` or `index.md` describes its contents,
  attach that description to results from the folder, as QMD's context tree
  does. Read the description from Markdown, not from new config.
- **Why:** QMD calls context "the key feature" for LLM document selection.
  _Unverified_ for this corpus; it needs evaluation.
- **Effort:** M.
- **Source:** QMD [Context Management](https://github.com/tobi/qmd#context-management)
  (`qmd context add`).
- **Status:** Evaluated 2026-12-04, not built (`docs/decisions.md`, "M6
  evaluated, not built"). Real notes corpora have almost no index files: one
  in a private real-world Polish notes corpus (3 of 59 notes) and none in
  the other two. The public evaluation sets have them only as upstream
  tables of contents. Prepending the context to rerank and judge input
  lowered nDCG@8 on g (0.418 → 0.416) and f (0.498 → 0.496), left
  answerable-empty and unsupported-answered unchanged, and grew rerank input
  by 13–15% on the public sets. Output-only context would mostly repeat
  table-of-contents boilerplate.

## Unfinished or inconsistent in this repository

### U1. Decide the release status of retrieval v2 before shipping binaries — P1

- **What:** Either run a fresh frozen held-out evaluation that passes gates, or
  record an explicit owner decision in `docs/decisions.md` accepting v2 despite
  the failed gates. Then complete the release checks the report lists as not
  performed: 4096-dimension scale, clean machine and release.
- **Why:** The evaluation records `NO_ROLLOUT` and says "no default rollout
  follows from this report". The code nevertheless ships v2 as the only default,
  and PR #6 is about to publish release binaries. Users need to know what
  quality claim a release makes.
- **Status:** v0.x decision recorded in `docs/decisions.md`; remains open for
  1.0. 2026-12-03: the fresh frozen evaluation records `NO_ROLLOUT` ([#15],
  `docs/evaluation/retrieval-v2-fresh-results.md`): quality gates pass, but
  three searches failed in expansion and all ten completed unsupported
  questions returned results. Those two gate failures are tracked as U8 and
  U15. 2026-12-03: after U8 (#20), U15 (#21) and U14 (#23), the third frozen
  held-out evaluation records `PASS` ([#22],
  `docs/evaluation/retrieval-v2-heldout3-results.md`): every gate passed,
  useful@8 +0.359 and nDCG@8 +0.205 over baseline, no failed search, and no
  results for the 11 unsupported questions. The release checks above remain.
- **Effort:** M. Most of the cost is evaluation and documentation, not code.
- **Source:**
  - `docs/evaluation/README.md:4-5`.
  - `docs/evaluation/retrieval-v2-heldout.md:6-7`, `:39-41` (unsupported-answer
    gate exceeded), `:68-71`.
  - `src/config.ts:6-7`, `src/search.ts:273`.

### U2. Disclose that search sends stored passages to the reranker — P1

- **What:** Correct every statement of what search sends to providers. Search
  sends the query to the expansion model, and up to 40 complete stored passages
  to the reranker, both through OpenRouter. The PRD is wrong too, not only the
  README:
  - `README.md:72`: "`search` embeds only the query";
  - `README.md:115-116`: providers receive "query text during search";
  - `PRD.md:343`: search's "only remote operation is query embedding";
  - `PRD.md:542`: providers receive "queries during search".

  The README's own "Prior art" section (`README.md:180-181`, from #7) already
  says expansion and reranking run through OpenRouter, so the README now
  contradicts its line 72.

- **Why:** PRD §14 requires clearly documenting what providers receive, and
  users decide what to index on that basis. Today every maintained document
  understates it.
- **Effort:** S. README edits plus a PRD amendment for §10 and §14, not just a
  two-sentence note. It overlaps U4 and the planned README rewrite.
- **Source:** the lines above, `docs/retrieval-contracts.md:43-44` (rerank sends
  complete `documents`, 1–40), `docs/retrieval-v2-design.md:60`.
- **Status:** Done 2026-12-03 in [#11]. PRD amendment A1 corrects §1, §2,
  §5, §12 and §14, and §14 lists what each model receives. It also corrected
  the README privacy section, which [#9] had already rewritten.

### U3. Stop YAML frontmatter from being chunked as a heading — P1

- **What:** Recognize a leading `---` YAML block before heading parsing. The
  closing `---` currently matches the setext H2 rule. Probing
  `chunkSource` with `---\ntitle: Auth\nstatus: accepted\n---\n# Auth…` produced:
  - a passage `---\ntitle: Auth\n` with no heading;
  - a passage whose heading is `status: accepted`.
- **Why:** Junk headings appear in results and in embedding context. Metadata
  fragments compete with real passages. Frontmatter is common in knowledge-base
  conventions (see M3).
- **Effort:** S–M. The parser fix is small, but it changes the chunker identity
  (then `markdown-lossless-v2`), so every user re-embeds on the next `prepare`.
- **Source:** `src/chunks.ts:87-93`, `src/chunks.ts:7`.
- **Status:** Done 2026-12-03 in [#12]. A leading frontmatter block joins the
  first passage instead of forming headings. The chunker identity is now
  `markdown-lossless-v3`.

### U4. Reconcile README, decisions and PRD with the shipped v2 pipeline — P1

- **What:** Bring the maintained documentation in line with v2 and say which
  document is authoritative. The planned end-user README rewrite overlaps this
  item, U2 and M1.
- **Why:** These documents still describe the v1 behaviour, and agents and users
  will configure and debug from them. The PRD even says "No reranking LLM is
  used". This ranks above M1: an agent guide is only useful once the documents
  it points to are true.
- **Effort:** M. It spans three documents, and the PRD needs either amendments
  or a clear "superseded by" pointer.
- **Source:**
  - **Default model.** `README.md:97` and `PRD.md:595` say
    `openai/text-embedding-3-small`. The code default is
    `qwen/qwen3-embedding-8b` (`src/config.ts:6`). The PRD's profile example
    (`PRD.md:189-198`) also shows that model with 1,536 dimensions.
  - **Ranking.** `README.md:73-74` and `docs/decisions.md:79-84` describe cosine
    plus lexical bonuses with a 0.25 minimum. v2 uses RRF and rerank with cutoff
    0.435546875 (`src/search.ts:273`). `PRD.md:360` says "No reranking LLM is
    used"; `docs/decisions.md:135-137` (from #7) now records that the v2 brief
    supersedes that exclusion, but the PRD itself still says it.
  - **Batch size.** `README.md:66` says batches of 64. The Qwen limit is 32
    (`docs/retrieval-contracts.md:31-32`).
  - **Chunker identity.** `docs/decisions.md:52` named `markdown-blocks-v1`, and
    `PRD.md:196` named `markdown-sections-v1`. The code used
    `markdown-lossless-v2` (`src/chunks.ts:7`). Now `docs/decisions.md` names
    the current identity, `markdown-lossless-v3`, and the PRD names none
    (amendment A3).
  - **Error codes.** The README list omits 13 codes, including
    `EXPANSION_FAILED`, `RERANK_FAILED`, `SEARCH_TIMEOUT`, `QUERY_TOO_LARGE`,
    `SOURCE_INVALID`, `CONFIG_INVALID`, `REPOSITORY_INVALID`,
    `ARGUMENT_INVALID`, `CREDENTIALS_SAVE_FAILED`, `SETUP_REQUIRES_TTY`,
    `SETUP_CANCELLED`, `INDEX_WRITE_FAILED` and `INTERNAL_ERROR`
    (`src/errors.ts:1-33`, `README.md:105-109`).
  - **Build note.** `README.md:126` still says "The supported build for this PR
    is Linux x86_64".
  - **Config.** Do not document `retrieval.model` as it stands; U12 removes or
    restricts it first.
- **Status:** Done 2026-12-03 in [#11]. The PRD now opens with a status note
  naming the authoritative documents, and dated amendments A1–A7 are listed in
  its §19. Most README and `docs/how-it-works.md` fixes had already landed in
  [#9]. After U12, `docs/how-it-works.md` documents `retrieval.model`.

### U5. Name the offending file in `SOURCE_INVALID` — P2

- **What:** Add the repo-relative path and a reason (symlink, invalid UTF-8,
  unreadable) to the error details. Repository paths are not secrets.
- **Why:** One symlink or one non-UTF-8 file fails the whole `prepare` with no
  hint of which file. Reproduced with the built binary, for both a symlink and
  `\xff\xfe` bytes. Agents cannot repair what they cannot locate.
- **Effort:** S. Add a typed details field, as other errors already have. It
  relaxes a deliberate redaction rule, so it needs an owner decision first:
  `src/errors.ts:50` says "Never serialize an arbitrary exception: it may
  contain paths, input or secrets." Only the repo-relative path and a fixed
  reason value may be added, never exception text.
- **Source:** `src/chunks.ts:269`, `:285-287` (the catch-all rethrow),
  `src/errors.ts:21-22`, `:38-44`, `:50`.
- **Status:** Done 2026-12-04, decided under the owner's startup direction.
  `SOURCE_INVALID` lists the offending repository-relative paths in `files`
  (first 20, with `fileCount`), each with a fixed `reason` (`symlink`,
  `not_directory`, `not_regular_file`, `unreadable`, `invalid_utf8`,
  `unprocessable`) and an action per reason. `status` `freshness` carries the
  same fields. See `docs/decisions.md`, "Name the offending file in
  SOURCE_INVALID".

### U6. Add `--help`, and accept queries that start with `-` — P2

- **What:** `--help`, `-h` and `help` should print usage. Today they fail with
  `ARGUMENT_INVALID` and exit 1. `search "-v flag meaning"` is rejected, and
  there is no `--` separator.
- **Why:** These are first-contact UX for people and agents probing the tool.
  Flags and options are legitimate query text. PR #6 adds only `--version`, and
  its tests keep `help` invalid.
- **Effort:** S. Usage text must stay JSON on stdout (PRD §11), or the PRD
  amended to allow human help text.
- **Source:** `src/arguments.ts:8-28` (`!value.startsWith('-')` at `:24`).
  Exercised with the built `dist/iglo.memory`.
- **Status:** Done 2026-12-03 in [#13]. `--help`, `-h` and `help` print a
  JSON usage object on stdout and exit 0. `search -- "<query>"` accepts a query
  that starts with `-`. PRD §12 lists the options.

### U7. Re-measure search performance at 4096 dimensions on the product path — P2

- **What:** Rerun the 10,000-chunk benchmark at 4096 dimensions, the production
  default, through the compiled CLI with expansion and rerank stubbed, and
  publish the numbers.
- **Why:** The maxima published at the time (524 ms and 629 ms, measured
  2026-09-05) were for 1,536 and 3,072 dimensions, before query expansion and
  reranking were added. PRD §16 requires under one second for local work. The
  default in-process mode already called `search()` with expansion and rerank
  stubbed; only the `IGLO_BENCH_PROFILE=1` stage breakdown timed the unused
  v1-style `rank()`, so its per-stage numbers did not describe the product path.
- **Effort:** S–M. The scripts existed, but `docs/verification.md` needed
  updating. The benchmark also created its fixture with
  `mkdtempSync('/tmp/iglo-benchmark-')`. At 4096 dimensions, 10,000 float32
  vectors take about 164 MB, which is risky where `/tmp` is a small RAM disk.
- **Source:** `docs/verification.md:57-60`, `:72`. `scripts/benchmark.ts:19-20`,
  `:75`, `:91` (profile branch), `:108-123` (default `search()` path).
  `docs/evaluation/retrieval-v2-heldout.md:70`. `PRD.md:576`.
- **Status:** Done 2026-12-03 in [#14]. The benchmark fixture now goes under
  `$TMPDIR`, and the `IGLO_BENCH_PROFILE=1` branch is gone with `rank()`.
  `docs/verification.md` publishes the 4096-dimension numbers. The compiled CLI
  took over one second; U14 follows that up.

### U8. Decide how to handle an expansion that fails literal validation — P1, _needs decision_

- **What:** Options:
  - one constrained retry of expansion;
  - continue with original-query retrieval only, adding an explicit
    `expansion: "skipped"` field;
  - keep the current error.
- **Why:** The only held-out product failure was an expansion that dropped the
  protected literal `SHA-256`. That failed the whole search, although the
  original query alone would still have been answerable. The current behaviour
  is a deliberate design choice, which is why this needs a decision.
- **Status:** Raised from P2 to P1 on 2026-12-03. In the fresh frozen
  evaluation ([#15]) all three proposal failures were `EXPANSION_FAILED` from
  this check, and they alone failed the `failedQueries` gate (3, maximum 1).
  The expansion model answered each time; one variant broke the literal check
  and the whole search failed: f16 backticked `uv lock --no-sources`, f31 wrote
  `HTTP/2` for `HTTP2`, and f47 dropped `HeroDevs`. Re-running `parseExpansion`
  on the recorded responses reproduces each rejection. The f47 failure also
  made `unsupported.misleading` inconclusive. U1 cannot pass while this stays.
  Done 2026-12-03 in [#20]: an invalid variant is dropped and the rest are
  used; if none survives, search runs with the original question alone. A new
  `expansion` field reports `complete`, `partial` or `skipped`. In the third
  held-out evaluation ([#22]) no search failed and 5 of 50 were `partial`.
- **Effort:** M. It touches design, tests and possibly re-evaluation.
- **Source:** `docs/evaluation/retrieval-v2-heldout.md:33-35`,
  `docs/retrieval-v2-design.md:81-82`,
  `docs/evaluation/retrieval-v2-fresh-results.md` ("Failures").

### U9. Remove dead ranking code, unused exports and duplicate helpers — P3

- **What:**
  - Delete `rank()` and `presentCandidates()`. The production path does not use
    them, the comment still says "T05 reranks", and only tests and benchmarks
    call them.
  - Delete `EXPANSION_PROMPT_VERSION`, which is referenced nowhere.
  - Un-export `LEXICAL_PROFILE`, which is used only inside `src/lexical.ts`.
  - Merge the two `record()` type guards (`src/config.ts`, `src/files.ts`) and
    make the `src/lexical.ts` `record()`, which returns the value and throws
    `INDEX_INVALID`, a wrapper around the shared guard. Merge the two ENOENT
    helpers.
- **Why:** Less surface to keep consistent. Dead code also skews benchmarks
  (U7).
- **Effort:** S.
- **Source:**
  - `src/search.ts:122-145`, `src/expansion.ts:8`, `src/lexical.ts:4`.
  - `src/config.ts:14`, `src/files.ts:78`, `src/lexical.ts:104`.
  - `src/files.ts:15`, `src/repository.ts:14`.
  - Unused exports found with `knip` and confirmed with `grep`.
- **Status:** Done 2026-12-03 in [#14]. It also un-exported
  `comparePassages` and the test `fixtures` array. knip then reported one new
  unused export, `SOURCE_ROOTS` from [#13]; [#17] un-exports it.

### U10. Remove or populate the stray tracked `.agent/memory.json` — P3

- **What:** The repository tracks `.agent/memory.json` with a UUID project name
  and the old `openai/text-embedding-3-small` model. There are no knowledge
  folders. An autosave commit added it. Either delete it, or dogfood the tool by
  moving `docs/decisions.md` content into `.agent/decisions/`.
- **Why:** It looks like a template for users but carries a non-default model.
  Running `prepare` in this repository would silently use it.
- **Effort:** S.
- **Source:** `.agent/memory.json`, commit `cccbfbe`.
- **Status:** Done 2026-12-03 in [#14]. The file is deleted, and
  `.gitignore` ignores `/.agent/memory.json` and `/.agent/memory-index/` at the
  repository root.

### U11. Report preparation progress on stderr — P3

- **What:** Print scan and batch progress on stderr only when stderr is a
  terminal.
- **Why:** A first `prepare` of a large knowledge base runs many sequential
  embedding batches without any output. The PRD allows progress on stderr.
- **Effort:** S.
- **Source:** `src/prepare.ts:72-90` (batch loop, no output), `PRD.md:368`.
- **Status:** Done 2026-12-03 in [#13]. When stderr is a terminal, `prepare`
  prints one scan line and one line per embedding batch there.

### U12. Remove or validate the half-implemented `retrieval.model` setting — P2

- **What:** Either remove `retrieval.model` from the config, or reject any value
  other than `voyageai/rerank-2.5` with `CONFIG_INVALID` when the config is
  loaded. Removing it is simpler while only one reranker is supported.
- **Why:** The config accepts any well-formed string. Search passes it to the
  reranker, which throws `RERANK_FAILED` with reason `provider` for anything but
  the default. So any other value breaks every search that has candidates. The
  `RERANK_FAILED` message does say "Check the model", but its details carry
  `reason: 'provider'`, which points at the provider rather than the config.
  Documenting the setting as it stands (U4) would invite that failure.
- **Effort:** S. A config check or removal, plus tests.
- **Source:** `src/config.ts:7`, `:11`, `:18-26` (`validText`, which accepts any
  well-formed single-line string), `:38-42` and `:47` (validates and returns
  `retrieval.model` with only that check), `src/errors.ts:27` (message),
  `src/search.ts:264-267` (passes it to rerank), `src/rerank.ts:12-14` (rejects
  it).
- **Status:** Done 2026-12-03 in [#14], by validation rather than removal, so
  existing valid configs keep working. When `retrieval` is present, its `model`
  must be `voyageai/rerank-2.5`; anything else fails with `CONFIG_INVALID` when
  the config loads.

### U13. Replace the dynamic import in `scripts/benchmark-cli.ts` — P3

- **What:** `scripts/benchmark-cli.ts:33` runs `await import('@/src/cli')`.
  AGENTS.md forbids dynamic imports. The import is dynamic so the `fetch` stub
  is installed before the CLI starts. Move the stub into its own module and
  import it statically before `@/src/cli`; ES modules evaluate in import order.
- **Why:** Keeps the project's import rule without exceptions. Lint does not
  catch it today, so it has to be fixed by hand.
- **Effort:** S. Verify with `IGLO_BENCH_CLI=1` after the change.
- **Source:** `scripts/benchmark-cli.ts:1-33`, `AGENTS.md`.
- **Status:** Done 2026-12-03 in [#14]. The stub lives in
  `scripts/benchmark-fetch-stub.ts`, imported statically before `@/src/cli`.

### U14. Investigate search latency at 4096 dimensions — P2

- **What:** Find where search time goes at the default 4096 dimensions, then
  decide whether a fix is needed. Investigations:
  - rerun the 4096-dimension benchmark on an idle host;
  - profile compiled-CLI startup;
  - profile snapshot and vector loading.
- **Why:** PRD §16 asks that "vector search must complete in under one second
  excluding query embedding latency" for up to 10,000 chunks. On 2026-12-03, at
  4096 dimensions on 10,000 chunks, with expansion and rerank stubbed:
  - the compiled CLI had a warm median of 1420 ms and a p95 of 1853 ms;
  - in-process `search()` had a median of 708 ms and a maximum of 998 ms;
  - a 1,536-dimension CLI control had a median of 1073 ms;
  - `--version` alone took about 360 ms.

  The host was loaded (load average 5.6–7.4). The in-process maximum is just
  under the limit, and agents run the CLI. No cause is established yet.

- **Status:** Done 2026-12-03 in [#23]. Ranking, scores and the index format
  are unchanged. The compiled CLI's warm median fell from 1183 ms to 519 ms
  (p95 540 ms) on the same host, and `--version` from 350 ms to 17 ms
  (`docs/verification.md`). Most of the time had gone to loading the tokenizer
  as a JS module, building tokenizers for every query and allocating in sort
  tie-breaks. Cold search, after page-cache eviction, still takes about
  1.4 s (median 1445 ms); U16 tracks that.

- **Effort:** S to investigate. Any fix is sized after profiling.
- **Source:** `docs/verification.md` ("Search performance"), PRD §16,
  `scripts/benchmark.ts`, U7 ([#14]).

### U15. Decide what search returns for questions the notes cannot answer — P1, _needs decision_

- **What:** Make search abstain when nothing in the notes answers the
  question. Options:
  - a calibrated rerank score cutoff that can return an empty result;
  - an explicit no-answer signal in the response alongside the results;
  - keep returning the best matches and leave the judgement to the agent.
- **Why:** In the fresh frozen evaluation ([#15]) the proposal returned results
  for all 10 of the 10 completed unsupported questions (the gate allows 1); the
  baseline did the same for 11 of 11. The current score cutoff did not empty
  any of them. These were deliberate on-topic near-misses, so this is not
  comparable to the earlier 2 of 11. No excerpt was judged misleading, but an
  agent cannot tell an answer from a near-miss. U1 cannot pass while this
  stays.
- **Effort:** M. Calibration needs development questions, not the held-out set,
  and a new frozen evaluation afterwards.
- **Status:** Done 2026-12-03 in [#21]. Search returns no passages unless the
  best rerank score is at least 0.85, or at least 0.07 above the best cosine of
  the question. The output says `found: false` with a `reason`. In the third
  held-out evaluation ([#22]) it returned nothing for all 11 unsupported
  questions, and also for 3 of 39 answerable ones (g01, g11, g38). U17
  recalibrated it for recall after dog-fooding.
- **Source:** `docs/evaluation/retrieval-v2-fresh-results.md` ("Gates",
  "Unsupported questions"), `src/search.ts` (score cutoff).

### U16. Make cold search faster — P3

- **What:** Options left open by U14 ([#23]):
  - a packed vector file per snapshot under a new `schemaVersion` (one open and
    one hash instead of 10,000), which needs one `prepare` rebuild;
  - loading vectors while the embedding and expansion requests are in flight;
  - cheaper snapshot validation, such as a cache keyed by the snapshot digest;
  - one pass over the vectors for all query vectors.
- **Why:** After U14, warm search at 4096 dimensions on 10,000 chunks is under
  one second, but cold search still takes about 1.4 s. On the current format
  the rest is I/O and integrity checks: about 250 ms to open and hash the
  vector files and about 170 ms to parse and validate a 21 MB snapshot.
- **Effort:** M–L. The first and third options change the index or integrity
  design.
- **Status:** Done 2026-12-04. The question's embedding is sent before the index
  loads, and its backup request after 750 ms instead of 2 s. Schema 4 packs
  the vectors into one file checked with XXH3-64, and stores compact keyword
  postings. An older index fails with `INDEX_INCOMPATIBLE` until `prepare`
  rebuilds it; that rebuild reuses every vector and sends nothing. On 10,000
  passages with providers emulated at 750 ms (embedding) and 350 ms (rerank),
  the cold p50 fell from 6.4 to 1.5 s and the warm p50 from 3.7 to 1.4 s, and
  peak memory from 2.2 to 1.0 GB. All 570 evaluation searches return the same
  output. See the
  [decision](decisions.md#faster-search-overlap-earlier-hedge-packed-index-2026-12-04).
- **Source:** [#23] ("Remainder for the roadmap"), `docs/verification.md`
  ("Search performance").

### U17. Recalibrate abstention for recall on short Polish note queries — P1

- **What:** Lower the abstention rule's lift threshold, and flag the weaker
  results instead of dropping them.
- **Why:** Dog-fooding on a Polish repository of terse bullet notes returned
  `found: false` for 2 of 5 real queries that a note line answered. The U15
  rule was fitted on mostly English technical documents. Polish note queries
  rarely reach the 0.85 confident score, so they rest on lift alone, and 0.07
  cut into the weak answers.
- **Effort:** S–M.
- **Status:** Done 2026-12-03 in [#28]. The lift threshold is now 0.025, and
  results kept by a lift below 0.07 carry `confidence: "low"`. On the synthetic
  Polish set ([dogfood-pl](evaluation/dogfood-pl/README.md)), answerable
  questions with no results fell from 5 to 2 of 45 (4 to 2 in flat lists). On g
  they fell from 3 to 1 of 39, with 1 of 11 unsupported questions now
  answered, within the gate. See the
  [decision](decisions.md#abstain-less-recall-first-lift-threshold-2026-12-03).
- **Source:** `src/search.ts` (`ABSTENTION`),
  `scripts/retrieval-eval/abstention-recall-fit.ts`.

### U18. Keep unrelated bullets out of one passage in flat note lists — P2

- **What:** When a note file is one long bullet list, chunk it so one passage
  does not hold many unrelated bullets. For example, split at bullet
  boundaries into smaller passages, or at date or name prefixes. This changes
  the chunker identity and needs a `prepare` rebuild.
- **Why:** In the flat layout of the synthetic notes, four near-miss questions
  ("co Marek mówił o licencjach") returned results with high confidence. One
  passage held both the person and the topic in unrelated bullets, so the
  reranker lifted it by 0.15–0.18. The same facts under headings leaked only
  one. Smaller passages may also help the answers that are still missed
  (p37, "jak zrobić rollback lumo.dev"). This is unverified.
- **Effort:** M. It needs a chunking change, new captures on both note layouts
  and the g corpus, and a refit of U17.
- **Next (after U23):** lexical evidence cannot tell a near-miss from its
  answer, so the remaining empty answers (p43: one bullet inside a long
  section) need smaller passages first. Index each bullet and table row as
  its own passage, next to its section, with its heading path.
- **Status, 2026-12-04:** done. Each list item and table row is indexed and
  reranked next to its passage, ranks it and places its snippet. Abstention
  still reads passage scores: counting item scores answered 2 more private
  questions but leaked one more unsupported question on each private copy and
  synthetic layout. No answerable empty changed on any set. nDCG@8 is level
  on g, slightly up on both synthetic layouts, and up on f when moved
  excerpts are unit-credited (strict f falls because they are ungraded).
  Billed cost per search fell about 12%. See the
  [decision](decisions.md#index-list-items-and-table-rows-2026-12-04).
- **Source:** U17 ([#28]), `src/chunks.ts` (blocks merged up to 500 tokens),
  `docs/evaluation/abstention-recall.json` (`notes-flat` rows).

### U19. Cache every paid call; preflight cost; report billed cost — P1

- **What:** A persistent, content-addressed cache for every paid call:
  embeddings, expansion and rerank, keyed by model. It covers `prepare`,
  `search` and the evaluation, and the stock baseline through a caching proxy.
  - Before spending, a preflight prices the uncached work, with a cap.
  - A document too large to embed, or one the provider rejects, is skipped
    instead of failing the run.
  - Every evaluation run records its billed cost per call type, and the key's
    usage before and after.
- **Why:** The third held-out evaluation was reported at $0.93, but it was
  billed about $0.05. The rest was cap reservations for a baseline that
  reports no usage. Reruns and resumed runs paid again for everything. Now a
  cold run of 50 questions bills $0.042, an unchanged rerun $0, and a
  one-paragraph edit $0.0025 ([paid-call cost](evaluation/paid-call-cost.md)).
- **Status:** Done ([#26], [#27]). Ranking is byte-identical to v0.1.2 given
  identical provider responses (`test/replay.test.ts`).
- **Source:** [#26], [#27].

### U20. Replace the deprecated expansion model — P1

- **What:** `openai/gpt-5.6-luna` is being deprecated. Compare candidate
  expansion models, expansion off and rerank off, all on the held-out-3
  questions. Use the measurement variants (`proposal.expansionModel`,
  `proposal.rerankModel`) and the rescore script.
- **Why:** Expansion is about a third of each search's bill, and search breaks
  when the model goes away.
- **Effort:** M. Embeddings and the baseline come from the cache, so a variant
  costs about $0.01–0.04 per 50 questions.
- **Status:** Done 2026-12-03. Expansion is off: on g, both synthetic note
  layouts and the private set it changed no abstention outcome and no g
  useful@8 grade, and turning it off cuts search p95 to 0.7 s and the bill per
  search by about 30%. `openai/gpt-6-luna` at reasoning `none` is pinned as
  the vetted setting to turn it back on. Rerank stays: turning it off or
  using any of five other rerankers fails a gate. It is now pinned under its
  listed ID, `mongodb/rerank-2.5`. See the
  [decision](decisions.md#turn-query-expansion-off-2026-12-03), the
  [results](evaluation/model-replacement-results.md) and the
  [procedure](model-replacement.md).
- **Source:** owner direction, 2026-12-03.

### U21. Stop abstaining on open questions whose topic is the answer — P1

- **What:** Give open questions (how does X look, how do I, why, what are the
  rules) a lower lift threshold than questions for one specific value.
- **Why:** On a private real-world Polish notes corpus (16 real queries), 2
  answerable queries still came back empty after U17. In both, the answer
  passage ranked first after rerank, above the cutoff. Abstention dropped
  them: the question is the topic itself, so the best cosine was as high as
  the rerank score (both lifts between −0.07 and 0). Held-out near-misses have the
  same scores, so no lift threshold for all questions separates them.
- **Effort:** S.
- **Status:** Done 2026-12-03 (v0.1.5). `src/question.ts` detects open
  questions, which need a lift of −0.0875 instead of 0.025. On a private set
  of 66 queries (55 answerable, 11 unsupported), answerable questions with no
  results fell from 4 to 1, and unsupported questions with results stayed at 0. The owner's 2 misses are both answered. g stays at 1 of 11 unsupported
  questions with results, and no g or f question changes state. The synthetic
  notes lose their last empty answers in the flat layout (2 to 0 of 45) and
  one of two under headings. See the
  [decision](decisions.md#open-questions-relax-the-lift-rule-2026-12-03).
- **Source:** `src/question.ts`, `src/search.ts` (`ABSTENTION.openLift`),
  `scripts/retrieval-eval/abstention-open-fit.ts`.

### U22. Stop abstaining on permission and how-to questions — P1

- **What:** Keep the results of open questions ("jak deployować X", "how do I
  X") and yes/no permission questions ("czy wolno mi X", "can I X") when the
  reranker rates their best passage well, whatever its cosine.
- **Why:** Dog-fooding v0.1.5 and v0.1.6 each left one real query empty
  although a note answers it: a permission question and a how-to question
  about the same note. In both, the answer ranked first after rerank (0.72
  and 0.69), but the question's cosine to it was higher (0.78 and 0.79). The
  lift was negative, and below the threshold for the question's class.
- **Effort:** S.
- **Status:** Done 2026-12-03. `src/question.ts` adds a permission kind. An
  open or permission question whose best rerank score is at least
  `topicScore` (0.61) needs no lift. On a private real-world Polish notes
  corpus of 119 queries (the earlier 66, both owner misses, and new yes/no
  and how-to classes), answerable questions with no results fall from 6 of 93
  to 1, and unsupported questions with results stay at 0 of 26. g, both
  synthetic layouts (now with yes/no and how-to questions), and g useful@8 and
  nDCG@8 are unchanged. See the
  [decision](decisions.md#permission-and-how-to-questions-2026-12-03).
- **Source:** `src/question.ts`, `src/search.ts` (`ABSTENTION.topicScore`),
  `test/no-gatekeeping.test.ts`.

### U23. Let Polish words find their notes; test lexical overrides of abstention — P1

- **What:** Make the BM25 leg understand Polish questions (drop filler words,
  match six-letter stems, fall back to character trigrams). Then test whether
  strong lexical or retrieval evidence (both lists rank the passage first, it
  holds most of the question's terms) or per-class profiles can stop
  abstention from emptying answerable questions.
- **Why:** A survey of 16 tools found that lexical evidence overrides score
  floors elsewhere, and that no tool handles Polish morphology. BM25 could
  not connect `deployować` with `deploy`.
- **Effort:** S–M.
- **Status:** Done 2026-12-03. The lexical leg ships, with no index rebuild.
  The answer reaches the BM25 top 8 for 75 instead of 60 of 92 private
  questions, and all 73 answerable questions in both synthetic layouts. End to
  end nothing moves: answerable empty and unsupported with results are
  unchanged on every set, and useful@8 is unchanged. nDCG@8 changes by −0.004
  on g (one question, where the snippet misses the answer sentence) and by
  +0.001 on f. No override passes: each one that answers an empty question
  leaks private or g near-misses. See the
  [decision](decisions.md#polish-aware-lexical-search-2026-12-03).
- **Source:** `src/lexical.ts`, `scripts/retrieval-eval/abstention-veto-fit.ts`,
  `scripts/retrieval-eval/abstention-capture.ts` (`matchedTerms`).

### U24. Ask a model whether the notes answer when search would abstain — P1

- **What:** When the abstention rule would return nothing but the best passage
  is close to it, send the question and the best five passages to a cheap
  model. Return the results, marked low confidence, when it quotes a passage
  that answers.
- **Why:** After U18, 12 answerable questions across the evaluation sets were
  still empty, and every lexical, rank and threshold rule tried in U21–U23
  that answered them also answered unsupported questions.
- **Effort:** M.
- **Status:** Done 2026-12-04. `openai/gpt-6-luna` with reasoning `none`
  judges searches whose best passage passes the score cutoff with a lift of
  at least −0.15: 9.1% of the evaluation searches, and 2.8% of answerable
  ones. An answer must quote its passage verbatim. It answers 10 of the 12:
  every empty on g, both synthetic layouts and the earlier private copy, 5 of
  7 on the migrated private corpus, and the one owner control question that
  abstained. No unsupported question gains results on any set. useful@8 and
  nDCG@8 rise on both synthetic layouts and are level on g and f. The average
  search costs 3.5% more on these sets; judged searches take about 0.7 s
  longer. A judge failure or timeout falls back to abstaining. See the
  [decision](decisions.md#ask-a-model-when-search-would-abstain-2026-12-04).
  Follow-up 2026-12-04: the judge reads the five best passages whatever
  their score, a quoted passage below the cutoff is returned, and prompt v3
  answers both remaining empties on the migrated private corpus. One wrong
  judged answer there remains: no general prompt change fixed it. See the
  [decision](decisions.md#judge-the-five-best-passages-2026-12-04).
- **Source:** `src/judge.ts`, `src/search.ts` (`JUDGE_ZONE`, `judgePassages`),
  `test/judge.test.ts`, `test/no-gatekeeping.test.ts`.

### U25. Clear, actionable failures instead of crashes or silent results — P1

- **What:** For every failure of `init`, `prepare`, `search` and `status`,
  give an agent a stable code, a one-line message, the next step and whether
  a retry can help, and say what degraded when a search partly fails.
- **Why:** Network, key, credit, rate-limit and provider failures all came out
  as `EMBEDDING_FAILED` or `RERANK_FAILED` with a generic message; after
  `prepare`'s retries the error carried no details at all. A damaged index
  was rebuilt without saying so, and a stale index gave no hint.
- **Effort:** M.
- **Status:** Done 2026-12-04. Errors carry `action`, `retryable` and
  `retryAfterSeconds`; provider failures are classified into
  `NETWORK_UNAVAILABLE`, `TLS_FAILED`, `API_KEY_REJECTED`,
  `CREDITS_EXHAUSTED`, `RATE_LIMITED`, `PROVIDER_UNAVAILABLE`,
  `PROVIDER_TIMEOUT` and `MODEL_UNAVAILABLE`. A transient rerank failure
  returns unreranked results marked `degraded` (others still fail the
  search); a failed judge is listed there too.
  `status` reports `freshness` and `credentials`; `prepare` reports
  `rebuilt`; `init` copies a legacy key to the new location. See the
  [decision](decisions.md#clear-actionable-failures-2026-12-04) and
  [errors](how-it-works.md#errors).
- **Source:** `src/errors.ts`, `src/provider-errors.ts`,
  `src/search-transport.ts`, `src/embedding.ts`, `src/search.ts`,
  `src/credentials.ts`, `test/failure-modes.test.ts`.

### U26. Walk source folders by file descriptor, so a swapped parent is refused — P3

- **What:** On Linux, open each source folder with `O_DIRECTORY |
  O_NOFOLLOW` relative to its parent's descriptor, through
  `/proc/self/fd/<parent>/<name>`, list it through `/proc/self/fd/<fd>`, and
  open notes the same way. No path is resolved from the repository root
  after the first open.
- **Why:** The walk checks only the last part of a path before it lists a
  folder or opens a note (`O_NOFOLLOW`). A parent folder swapped for a
  symlink between that check and the use is still followed, out of the
  repository. It needs a same-user process racing the scan, so it is ordinary
  path validation today, as `checkAncestors` in `src/files.ts` says, and the
  docs claim no more (decision "Name the offending file in SOURCE_INVALID",
  follow-ups).
- **Effort:** S–M. `/proc/self/fd/N` resolves to the open folder whatever
  happens to its path, and Node's `openSync` accepts the flags; no native
  code. macOS has no equivalent short of `openat` in the native addon, so it
  would keep today's checks. Tests need a hook between the open and the list.
- **Source:** `src/chunks.ts` `walkSources` (`checkDirectory` then
  `readdirSync`), `src/files.ts` `readBytes`.
- **Status:** Done 2026-12-04, on Linux. `.agent` is opened by path; every
  folder and note below it is opened through its parent's descriptor and
  listed through its own, so a parent swapped for a symlink mid-scan is never
  followed, and the swapped path is named in `SOURCE_INVALID` (`symlink` or
  `not_directory`). Without `/proc`, and on macOS, the walk goes by path as
  before. A no-change 10k `prepare` is unchanged (scan 23.8 → 25.1 ms). See
  [decisions](decisions.md#walk-source-folders-by-file-descriptor-2026-12-04).

## After 1.0.0

Added 2026-12-10, from a comparison with
[Memorilla](https://github.com/snap-stanford/memorilla)
([arXiv 2610.21375](https://arxiv.org/abs/2610.21375)) and a literature
review. None of it is scheduled before 1.0.0. Each item has a full
specification, with its evidence, design, gates and stop conditions, in
[After 1.0.0: specifications](roadmap-after-1.0.md). N1–N3 change only how
quality is measured and come first: N4, N6 and N7 each ship only after a
measured gain on them. The owner decided N4, N6 and N7 on 2026-12-22
([decision](decisions.md#after-100-n4-n6-and-n7-2026-12-22)).

- **N1. End-to-end answer evaluation with four baselines (M).** A pinned
  reader answers each question closed book, from `search` output, from every
  note, and from lexical results. Today we measure retrieval only, and
  retrieval metrics track answer quality loosely (eRAG). Our private corpus
  (68,747 tokens) fits in one context window, so "read everything" is a real
  competitor.
- **N2. Automatic answer scoring against a reference (S–M, built, awaiting
  calibration).** A small LLM
  matches the answer to a reference answer, with a separate path for
  `NOT IN NOTES`. Reference matching agrees with humans at π 0.97–0.98, a
  reference-free judge at 0.72. Adopted after κ ≥ 0.8 against about 100 human
  labels. Frozen human-adjudicated evaluations stay the release gate.
  The labelling set and steps are in
  [answer scoring](evaluation/answer-scoring/README.md).
- **N3. Synthetic question sets (M).** Generated two-part, implicit,
  identifier and near-miss questions, filtered (closed-book answerable
  dropped) and spot-checked by a person. Each frozen set has 6 two-part
  questions, which scored 0.50 on one set and 0.833 on the other.
- **N4. Compound questions (M, approved conditionally).** Keep the full question
  for retrieval; rerank against each part and give each part at least one
  slot. With our embedder, sub-queries hurt first-stage retrieval but help at
  rerank (Stage-Aware Decomposition, NDCG@10 +5.9). Built only if N3 shows a
  two-part gap, and shipped only within the specification's gates, including
  p95 latency at most +1 s and p95 cost at most +$0.0005 per search.
- **N5. Scaling profile (S).** A sweep from 100 to 30,000 passages, with
  median and interquartile range, replacing the README's "about 500 notes"
  with a measured limit.
- **N6. A lower-trust session source (M, not now).** The harness
  writes short structured session records; iglo.memory indexes them as a
  `trust: "session"` source consulted only when the notes abstain or are low
  confidence. Extraction loses facts (LongMemEval, Mem0), but unfiltered
  experience hurts agents (2505.16067). Not rejected: reconsidered once N1 and
  N3 have results.
- **N7. A usage signal (S–M, approved).** `search` and `get` log
  returned, quoted and fetched passage IDs outside the repository;
  `status --usage` lists never-used notes and merge candidates for the agent
  to act on. No question text, no automatic deletion of notes, and an off
  switch. Conservative utility pruning helped 3 of 4 agents; aggressive
  pruning hurt 2 of 4.

## Considered and rejected

Each item conflicts with a principle in the PRD, so none should be built unless
that principle changes.

Three rows are close to items the owner has since decided on
([decision](decisions.md#after-100-n4-n6-and-n7-2026-12-22)), and stay
rejected themselves. N4 (approved conditionally) is not agentic multi-query: it
keeps one retrieval pass and generates no answer. N6 (not now, not rejected)
leaves session capture to the harness. N7 (approved) stores no question text,
unlike a cache of rerank scores.

| Candidate                                                 | Seen in                                                                                                                                                                                        | Reason                                                                                                                                                                              |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local embedding, reranking or GGUF/ONNX models            | QMD [GGUF Models](https://github.com/tobi/qmd#gguf-models-via-node-llama-cpp), thr, memsearch, ck                                                                                              | No local models; OpenRouter only (`PRD.md:62`, `:67`).                                                                                                                              |
| MCP or HTTP server, daemon mode                           | QMD [MCP Server](https://github.com/tobi/qmd#mcp-server), ck `--serve`, basic-memory                                                                                                           | No daemon or persistent process (`PRD.md:63`, `:580`). Agent integration is covered by the CLI plus M1.                                                                             |
| File watchers, auto-reindex on search                     | memsearch `watch`, mgrep `watch`, ck                                                                                                                                                           | Freshness is controlled only by `prepare` (principle 11; `PRD.md:69`).                                                                                                              |
| Hooks that capture or summarize sessions                  | memsearch [plugins](https://github.com/zilliztech/memsearch#how-plugins-work-claude-code-as-example), basic-memory plugin                                                                      | No auto-summarizing, no deciding what becomes knowledge, no hook installation (`PRD.md:64-65`, `:69`).                                                                              |
| Commands that write or edit memories                      | thr `add`/`edit`/`forget`, basic-memory `write`                                                                                                                                                | The tool never modifies Markdown (principle 10).                                                                                                                                    |
| Extra output formats (Markdown, CSV, XML, JSONL)          | QMD `--format`, ck `--jsonl`                                                                                                                                                                   | One response format (principle 5).                                                                                                                                                  |
| `--no-rerank`, vector-only or lexical-only modes          | QMD `search`/`vsearch`/`query`                                                                                                                                                                 | One search workflow (`PRD.md:66`).                                                                                                                                                  |
| LLM answer synthesis or agentic multi-query               | mgrep `--answer`, `--agentic`                                                                                                                                                                  | Second workflow with generated content (`PRD.md:362`).                                                                                                                              |
| SQLite, FTS5 or sqlite-vec storage                        | QMD [Data Storage](https://github.com/tobi/qmd#data-storage), PRs [#1024](https://github.com/tobi/qmd/pull/1024), [#1025](https://github.com/tobi/qmd/pull/1025)                               | No database (`PRD.md:63`). Snapshot files are the design.                                                                                                                           |
| Per-collection document processors (non-Markdown sources) | QMD [5cb6d33](https://github.com/tobi/qmd/commit/5cb6d33d729fd89af7ceddee53b066a1fe0aff34)                                                                                                     | Markdown-only scope. Adds an execution and trust surface.                                                                                                                           |
| Deactivating a document whose file grows past 10 MB       | QMD [92ac75a](https://github.com/tobi/qmd/commit/92ac75a0108ddfe419c5b8269eeda5ec1dd75ec9)                                                                                                     | The accepted decision is no local length rejection (`docs/decisions.md:42-50`).                                                                                                     |
| Freshness warnings in search output                       | QMD moved-file notice, thr `warnings`                                                                                                                                                          | Search must not inspect sources (principle 11, PRD §8).                                                                                                                             |
| Caching expansion responses and rerank scores             | QMD `llm_cache` table ([Data Storage](https://github.com/tobi/qmd#data-storage)), rerank score cache in [2cfaa6a](https://github.com/tobi/qmd/commit/2cfaa6a94e9c11929e750a8bd58463ed85045f20) | Rejected for now. It gives search a write path and persists queries, and results derived from passages, on disk. Revisit only with latency evidence (A2 is the cheaper first step). |
| Link-graph traversal                                      | basic-memory [Relations](https://github.com/basicmachines-co/basic-memory#relations)                                                                                                           | A second search workflow. Returning extracted links as result fields could fit later, but there is no evidence of need yet.                                                         |

[#9]: https://github.com/iglo-tech/iglo.memory/pull/9
[#10]: https://github.com/iglo-tech/iglo.memory/pull/10
[#11]: https://github.com/iglo-tech/iglo.memory/pull/11
[#12]: https://github.com/iglo-tech/iglo.memory/pull/12
[#13]: https://github.com/iglo-tech/iglo.memory/pull/13
[#14]: https://github.com/iglo-tech/iglo.memory/pull/14
[#15]: https://github.com/iglo-tech/iglo.memory/pull/15
[#17]: https://github.com/iglo-tech/iglo.memory/pull/17
[#20]: https://github.com/iglo-tech/iglo.memory/pull/20
[#21]: https://github.com/iglo-tech/iglo.memory/pull/21
[#22]: https://github.com/iglo-tech/iglo.memory/pull/22
[#23]: https://github.com/iglo-tech/iglo.memory/pull/23
[#26]: https://github.com/iglo-tech/iglo.memory/pull/26
[#27]: https://github.com/iglo-tech/iglo.memory/pull/27
[#28]: https://github.com/iglo-tech/iglo.memory/pull/28
