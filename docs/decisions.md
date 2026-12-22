# Design decisions

These accepted decisions explain the implementation and supersede conflicting
rules in the original [PRD](../PRD.md), which carries dated amendments that
point here. Usage is in the [README](../README.md); detailed command behavior,
configuration and credential handling are in [how it works](how-it-works.md).

## Shared credentials without a secret-management service

Users need to configure one key and reuse it across repositories and worktrees.
Store it in `~/.config/iglo.memory/credentials.json`, outside Git repositories, with
0700 directory and 0600 file permissions. `OPENROUTER_API_KEY` takes precedence;
interactive init/reset hides input. Save through a private temporary file and
atomic replacement, preserving the previous value if saving fails.

The CLI rename moved this directory. Keys saved under the pre-rename directory
(see the README migration note) remain usable through a read-only fallback
rather than a migration. Copying or moving a secret would add a second write
path, a window with two live copies or none, and cleanup decisions for a file
the user may still need for an older binary; reading in place has no race and
writes nothing. Resolution order is: the environment override; the new file;
the legacy file, only when the new file is absent. The legacy path passes the
same ownership, permission, symlink, hardlink, ancestor and repository checks.
An unsafe or malformed legacy file is `CREDENTIALS_INVALID`, never silently
skipped, because skipping would make a broken key look missing and prompt for
a new one. An invalid new location also fails rather than falling back. All
saves, including first-time init and `--reset-credentials`, write only the new
location; reset does not read either file, so it is also the recovery path when
the legacy file is unsafe. This deliberately includes an unsafe legacy
directory or path with no credentials file (for example a shared-mode directory
or a regular file in its place): first-time `init` and `prepare` fail with
`CREDENTIALS_INVALID`, whose hint offers reset or repairing/removing that path.
`init` prints which saved file it used and, after
saving, notes that a remaining legacy file is no longer read.

Trust other processes running as the same OS user. Static ownership, symlink,
hardlink and repository-containment checks catch ordinary unsafe locations;
this is not a vault or an adversarial same-user relocation defense. Concurrent
successful saves use last-commit-wins semantics without a credential lock.
An inode observed during atomic replacement may already have zero links;
that does not mean the file was an unsafe hardlink.

## One Markdown pipeline without hard input limits

Use the same heading/paragraph/code-block processing for every file. Group
complete blocks toward a soft size target. Do not reject inputs by length,
truncate them, classify files by size or enforce fixed overlap. This replaces
the original PRD's hard 5,000-character maximum and exact 500-character overlap,
which conflict with preserving arbitrary complete blocks and the owner's
requested behavior.

The first implementation (`markdown-blocks-v1`) used a soft 5,000-code-point
target and kept an indivisible oversized block intact. Retrieval v2 superseded
those details: the chunker identity is `markdown-lossless-v3`, the soft target
is 500 Qwen body tokens, and a block too large for the embedding input limit is
split at source boundaries without dropping text (see the
[retrieval design](retrieval-v2-design.md#preparation-and-storage)).

`markdown-lossless-v3` replaced `markdown-lossless-v2` to fix leading YAML
frontmatter. The closing `---` used to match the setext heading rule, which
produced a junk heading and a stray metadata passage. Frontmatter opens with
`---` on the first line, followed by a non-blank line, and closes at the next
`---` or `...` line. Every line in between must look like part of a YAML
mapping: indented, blank, a `#` comment, a `-` list item or a `key:` entry. Any
other line means the opening `---` is a thematic break, so it cannot swallow the
document up to a later `---`. Frontmatter is one block of body text, never
heading syntax, and stays whole when it fits the input limit. When only blank
lines follow it before the first heading, it joins that heading's section.
Otherwise it joins the text that follows it. It shares a passage with that text
unless together they exceed the soft target. It stays in a passage, rather than
out of the index, because snapshot coverage allows only whitespace outside
passages. Excluding it would need a new span kind and schema change. Its flat
keys are also returned as metadata
([below](#frontmatter-metadata-2026-12-04)).

Headings accompany embedding inputs and results. Provider limits can still
reject an input. Since the paid-call cache (below), `prepare` then isolates the
rejected passage and skips its document instead of failing the run.
Changing chunking changes embedding inputs and requires preparation again.

## Explicit snapshots and worktree-local coordination

> **Superseded (2026-12-06)** by [Committed vectors, built in memory](#committed-vectors-built-in-memory-2026-12-06): there is no snapshot any more. Kept for the record.

Preparation owns source scanning, change detection and document embedding.
Search owns query-side retrieval (embedding, expansion and reranking) over the
last published snapshot. It never checks source freshness, repairs data or falls
back to lexical-only search when a provider call fails. This keeps agent search predictable and allows it to work
when source Markdown has changed or cannot be read.

Each worktree owns its index. Preparation, snapshot loading, status and GC use
a bounded exclusive OS lock on the worktree directory. A small embedded Node-API
binding supplies POSIX flock; closing the descriptor or process exit releases
ownership. There is no stale-PID lockfile recovery or age-based lock theft.
Search sends its question's embedding request before taking the lock, and
releases the lock after loading all required data, before its other provider
calls.
GC uses published references, not current Markdown, as deletion authority.

Validated vector files and receipts are staged, and since schema 4 packed
into one checksummed file, before atomic snapshot replacement, which is the
publication point. Compatible receipts permit orphan reuse after an
interrupted preparation. Canonical profiles include model,
endpoint, dimensions and input-format/chunker/normalization identities; credentials
do not affect cache identity. Snapshot byte digests catch accidental vector
mismatches. These checks do not claim protection from malicious replacement of
both snapshot and vectors, or guaranteed power-loss/network-filesystem durability.

## Ranking, binary loading and runtime scope

Retrieval v2 replaced the original ranking (cosine similarity weighted 0.80
plus fixed exact-phrase, text, heading and filename token bonuses, with a 0.25
minimum score). The original question now drives both cosine retrieval over Qwen
vectors and prepared BM25. Typed query expansion adds lexical variants (BM25)
and vector/HyDE variants (cosine). Reciprocal-rank fusion uses constant 60, with
weight 2 for the original lists and 1 for expanded lists, protects the union of
both original top eights and fills up to 40 candidates. The Voyage
`rerank-2.5` reranker then orders those candidates by itself, and up to eight
results at or above the cutoff `0.435546875` are returned with ordinal
scores. The [retrieval design](retrieval-v2-design.md) records the details and
how the cutoff was chosen. Snippets contain at most 400 code points plus
ellipses; this bounds output, not accepted document length. There is no
full-document retrieval mode; a short passage may fit entirely within an
excerpt.

Keep validated little-endian float32 bytes as typed-array views where alignment
and host byte order allow, with explicit decoding otherwise. Avoid expanding
all vectors into boxed numbers: measured full-CLI runs at 10,000 chunks and
3,072 dimensions exceeded one second before this change. See the
[verification guide](verification.md) for the measurement method and limits.

Release builds are produced for linux-x64 and darwin-arm64, each on a native
GitHub-hosted runner for that OS and CPU (see
[Release platforms](#release-platforms-2026-12-04)). The
executable embeds Bun and the lock binding and requires the target OS C runtime
(glibc on Linux), but no separately installed Bun, Node, npm or Git. Every
platform's CI runs the full test suite, including the native-lock tests, the
source CLI flows, the PTY terminal harness against the packaged executable and
an installer round trip with a fixture-repository smoke test. Clean-machine
proof (networkless container without runtimes or Git) is Linux-only because it
needs Docker; for macOS the owner verifies a released build by hand on real
hardware. Other OS/CPU combinations, musl Linux and Windows are not supported.
The [release guide](releasing.md) lists the exact steps. Builds and the
supported source launcher disable repository dotenv and Bun
configuration/preload loading.

Release assets are GitHub Release tarballs with a combined `SHA256SUMS`. The
installer is a POSIX shell script that refuses to install anything whose
checksum entry is missing or does not match. It installs into the user's home
without root and needs no API token. Node-API headers are a pinned dev
dependency rather than system packages, so every platform compiles the lock
binding against the same header version.

## Bun APIs and imports

Use Bun's native APIs for hashing, ordinary script file I/O and subprocesses;
use global crypto for UUID generation. Keep the OS filesystem operations needed
for permissions, directories, exclusive creation, validated synchronous reads
and atomic rename. Removing those operations just to eliminate `node:` imports
would change the file-safety and publication guarantees. Path and OS utilities
also use Bun's supported `node:path` and `node:os` implementations.

All project module imports use `@/` mapped to the repository root. Oxlint checks
the rule and oxfmt keeps layout consistent. Builtins and packages retain their
normal names. The sole `require` exception is `@/dist/lock.node`, because Bun
requires `require()` to load Node-API addons; the alias remains statically
resolvable and the compiled executable embeds the addon.

## Provenance and prior art

iglo.memory is modeled on [QMD](https://github.com/tobi/qmd) (confirmed by the
owner, 2026-11-30). It is a separate implementation rather than a fork, and it
departs from QMD where the constraints below require.

The history supports this. The first commit (`57105f9`) adds only the PRD, which
already names QMD among things the tool must not require ([PRD](../PRD.md),
"Scope"). The retrieval-v2 brief (commit `d965d18`, later removed in `2c45625`)
made QMD's full retrieval mode "a measured comparator, not an architectural
definition of success", pinned at QMD commit
`dbfd0b4736aeaf761d1a16ca8e424f071df8feb9` (still pinned in
`scripts/retrieval-eval/cli.ts`), and linked its hybrid search implementation,
including fusion. The owner then set the target of quality "at least as good as
stock full QMD" (commit `7c9209f`), with corpus-specific gates in the
[release gates](evaluation/retrieval-v2-release-gates.md). Adopting QMD as the
product runtime was considered and rejected because its local-model runtime
conflicts with the standalone executable and its no-local-model constraint
(commits `d965d18` and `e1c8538`).

Query expansion and reranking arrived with retrieval v2; the same brief records
that the v2 request supersedes the PRD's exclusion of them (the [PRD](../PRD.md)
said "No reranking LLM is used" until its amendment A5). Typed
lexical/vector/HyDE expansion was adopted when the expansion research cited
QMD's documented routing of `lex` variants to BM25 and `vec`/`hyde` variants to
vector search (commit `8d52b0b`). The reciprocal-rank fusion constant 60 and
double weight for the original query were first specified in commit `d965d18`
(`docs/specs/retrieval-v2.md`); QMD's README documents the same values.

Deliberate differences from QMD, as implemented here:

- The index is a validated file snapshot under `.agent/memory-index/` in each
  worktree, which can be committed and searched as-is, with no SQLite or vector
  database. QMD keeps a SQLite index in the user's cache directory by default,
  with an optional project-local `.qmd/` index.
- Freshness is one explicit step: only `prepare` scans and embeds, and `search`
  never updates or repairs the index. QMD splits indexing into `update` and
  `embed` commands.
- All embedding, expansion and reranking run remotely through OpenRouter
  ([retrieval design](retrieval-v2-design.md)); QMD defaults to local GGUF
  models through node-llama-cpp.
- Reranking uses a hosted Voyage model and keeps reranker order; QMD blends
  a local Qwen3 reranker score with its fusion rank.
- Fusion adds no top-rank bonus; QMD documents one for documents ranked first
  to third in any list.
- There is no daemon or MCP server; QMD offers an MCP server with an HTTP daemon
  mode.
- It ships as one self-contained executable with one search mode and one JSON
  response format; QMD is installed as an npm package that runs on Node or Bun.

## License

iglo.memory is licensed under the MIT License (owner decision, 2026-12-03),
the same license QMD uses. `LICENSE` holds the MIT text with the line
"Copyright (c) 2026 Bartek Igielski".

QMD's copyright notice lives in a separate root `NOTICE` file, not in
`LICENSE`. No QMD source code is copied or adapted here: `src/` does not
reference QMD, and the evaluation scripts only run QMD as an external
comparator and read its SQLite index. What iglo.memory takes from QMD are
ideas and documented parameters (see
[provenance and prior art](#provenance-and-prior-art)), which the MIT
conditions do not cover. A second copyright line in `LICENSE` would mark parts
of the software as QMD's work, and none are. `NOTICE` keeps QMD's notice as attribution,
copied verbatim from QMD commit `8be0c42395c02ff73bce6d6c2e67d7905b0a771c`.
If QMD code is ever copied in, its notice must also travel with that code.

The `private` flag in `package.json` stays set. It only stops accidental npm
publication; the `license` field is `MIT`.

## Ship retrieval v2 as the 0.x default despite the failed frozen gates

The frozen held-out evaluation recorded `NO_ROLLOUT`
([held-out results](evaluation/retrieval-v2-heldout.md),
[release gates](evaluation/retrieval-v2-release-gates.md)). A failed embedding
transport attempt, retried successfully, left its bill unknown; the budget guard
then skipped 42 questions, so the unknown-cost and completion gates failed. In the supplemental
diagnostic, 2 of the 10 successful unsupported questions returned results; the
frozen maximum is one. The evaluation did not perform its 4096-dimension
scale, clean-machine or release checks. Separately, the release workflow now
runs `scripts/qa-clean.py` for each Linux platform in CI
([releasing](releasing.md#workflow)).

The owner delegated release judgment (2026-11-30). A three-model review chose to
ship v2 as the default for pre-1.0 releases, starting with v0.1.0 as a normal
(latest) release:

- On the same held-out set, v2 returned useful evidence for 38 of 39 answerable
  questions, against 23 for the native baseline and 17 for stock full QMD. The
  lower bounds of both paired 95% intervals are positive (+20.51 and +35.90
  points), and no misleading result was judged among the successful unsupported
  observations.
- The in-tree fusion-only `rank()` path was used only by tests and benchmarks,
  and has since been removed. It was never evaluated as a product mode, so it
  was not a safer fallback.
- A GitHub prerelease would break the installer's `releases/latest` default.

This is not a gate pass and asserts no parity with QMD. Open caveats: one of 50
actual searches failed in expansion (a generated query dropped the protected
`SHA-256` literal); per-search cost is not certified, because four transport
bills are unknown; there is no 4096-dimension scale check. Roadmap U1 stays open:
1.0 requires a fresh frozen evaluation that passes its gates.

U1 status (2026-12-03): the fresh frozen evaluation also records `NO_ROLLOUT`
([results](evaluation/retrieval-v2-fresh-results.md)). Quality gates passed
(useful@8 +0.231, nDCG@8 +0.283, both lower bounds above 0). Three proposal
searches failed in expansion (limit one), and the proposal returned results for
all ten completed unsupported questions (limit one). U1 stays open.

U1 status (2026-12-03, later): the third frozen held-out evaluation records
`PASS` ([results](evaluation/retrieval-v2-heldout3-results.md)). It ran on
`main` `9e7d46e`, with U8, U15 and U14 merged, over 50 new questions (g01–g50)
and an extended corpus. Every gate passed: useful@8 +0.359 (95% interval 0.205
to 0.513), nDCG@8 +0.205 (0.137 to 0.274), no failed search, no results for
the 11 unsupported questions, and p95 latency 7.03 s. The f01–f50 questions are
development data now. The other release checks under U1 remain.

## Hedge search query embeddings (2026-12-03)

Qwen query embeddings through OpenRouter have a long latency tail. In
development smoke searches, 2 of 9 searches failed with `EMBEDDING_FAILED`
after two 10-second attempts. In 30 pairs of simultaneous real requests, single
latency had a median of 0.9 seconds, a 95th percentile of 6.0 seconds and a
maximum of 21.0 seconds. Slow requests were mostly independent: 14 pairs had one
request over 2 seconds, and only 3 had both. A retry after a 10-second timeout
wastes those 10 seconds.

Search now hedges query embeddings. If the first request has not answered after
2 seconds, an identical second request starts. The first success wins and the
other is aborted. A transient failure before the hedge starts gets the usual
retry instead, so a stage still sends at most two requests. A permanent failure
from either request ends the stage. The 10-second per-request limit, the
30-second total deadline and `SEARCH_TIMEOUT` are unchanged. Hedging changes
only transport: models, inputs, ranking and output are the same.

The worst-case number of provider requests per search does not change. With
the default Qwen profile it is 8: two each for the query embedding, expansion,
generated-query embeddings (one batch) and rerank. Up to 4 requests can now be
in flight at once instead of 2. Each aborted request has an unknown bill.

Measured on development queries, alternating old and new transport (80 query
embeddings each): old median 0.9 s, 95th percentile 6.3 s, maximum 11.1 s;
hedged median 0.7 s, 95th percentile 3.1 s, maximum 4.6 s. Hedging sent 91
requests for 80 embeddings. Neither arm failed.

Alternatives not chosen:

- A longer per-request limit keeps waiting on a request that may take
  21 seconds and leaves less time for rerank.
- OpenRouter provider preferences (`sort: "latency"`, `order`) appear in the
  embeddings API schema, but the provider-routing guide lists them only for
  Responses, Chat Completions and Messages. Sorting disables load balancing and
  ties search to one provider's current performance.

Expansion (0.9–1.5 s) and rerank (0.3–0.4 s) showed no tail in 14 real
searches, so they are not hedged. Hedging expansion would also duplicate a
costlier generated response.

## Drop expansion variants that fail validation (2026-12-03)

Roadmap U8. Search used to fail with `EXPANSION_FAILED` whenever one generated
variant broke the protected-literal check, although every other variant and the
original question were fine. In the fresh frozen evaluation this failed 3 of 50
searches (f16, f31, f47), and the only failure of the earlier held-out
diagnostic (h44) was the same check. The owner's target is at most one
`EXPANSION_FAILED` per 50 searches, without weakening literal protection.

Search now validates each generated string on its own. A variant that loses or
invents a protected literal, or breaks another content rule (Unicode, control
characters, 512 code points, empty or punctuation-only text, the 40-word HyDE
limit), is dropped; the valid variants are used as before. If every variant is
dropped, search runs with the original question alone, which already drives
both original lists with twice the fusion weight and the rerank. The envelope
and the JSON shape remain a hard contract: a transport or provider error, a
refusal, invalid JSON, missing or extra keys, a non-string item or too many
items still fail with `EXPANSION_FAILED`. The literal rules themselves, the
prompt, models, fusion, rerank and cutoff are unchanged.

Nothing degrades silently. A successful search response now carries
`expansion: { status, variants, dropped }`: `complete` when nothing was
dropped, `partial` when some variants were dropped and others used, `skipped`
when all were dropped. `variants` counts the distinct variants used and
`dropped` the rejected ones. The field is additive; `responseVersion` stays 2.
An empty snapshot runs no expansion and has no `expansion` field. PRD amendment
A8 records the change.

Evidence, all on development questions (paid calls USD 0.058):

- Replaying the four failing responses keeps 1–4 valid variants each and drops
  1–4 (`test/expansion-replay.test.ts`). f16, f31 and f47 are the recorded
  fresh-run responses. The h44 response was never published, only its hash, so
  its fixture is a real 2026-12-03 h44 response with `SHA-256` removed from one
  variant.
- Two fresh expansion calls for each of d01–d30, h01–h50 and f01–f50 (260):
  the old rule would have failed 6 searches (2.3%, about 1.2 per 50: f31 twice,
  f36, f40, f46, f47). The new rule gave 0 `EXPANSION_FAILED`, 6 `partial`,
  0 `skipped`, dropping 6 of 1,118 generated strings. f36 was a garbled string with a
  newline inside a vector variant, which the old rule also rejected.
- Ten more calls each for f16, f31, f47 and h44: the old rule would have failed
  3, 8, 8 and 0 of 10; the new rule failed none and skipped none.

Alternatives not chosen:

- One constrained retry costs another 0.9–1.5 s and a second bill, and the
  failures are systematic rather than random: f31 rewrote `HTTP2` as `HTTP/2`
  in 8 of 10 repeats and f47 dropped `HeroDevs` in 8 of 10, so a retry would
  often fail again. Dropping needs no extra request.
- Falling back to the original query whenever any variant fails throws away
  valid variants; it is the `skipped` case, kept only for when nothing
  survives.
- Relaxing the literal check (for example treating `HTTP2` and `HTTP/2` as
  equal) would weaken the protection this decision is meant to keep.

Limits: the 1-in-50 target is met on development data only. A new frozen
held-out set must confirm it. Dropping changes which candidates reach the
reranker for searches that used to fail; their ranking quality was not
measured here. `retrievalRevision` is unchanged because searches that
succeeded before run exactly as before.

## Abstain when the notes do not answer (2026-12-03)

Roadmap U15. In the fresh frozen evaluation, search returned results for all 10
completed unsupported questions; the gate allows one. Those questions are
deliberate near-misses: the notes cover the topic but not the asked fact (for
example a documented default, asked as "our production value"). The single
rerank cutoff (`0.435546875`) cannot reject them: their best rerank scores
reach 0.81, while several answerable questions score below 0.70.

**Rule.** Search returns no passages unless the best rerank score is at least
`0.85`, or is at least `0.07` above the best cosine similarity between the
original question's embedding and any prepared passage. The per-passage cutoff
and the limit of eight still apply to everything that is returned. In code:
`ABSTENTION` and `abstains()` in `src/search.ts`.

The idea is "lift": a near-miss question is close to passages on its topic, so
its best cosine is high, but the reranker, which reads the question and the
complete passage, does not judge any passage to answer it. Its rerank score
stays near that cosine. An answerable question gets a rerank score well above
its cosine. A rerank score of 0.85 or more stands on its own: no unsupported
development question reached it (highest 0.807).

The rule applies only to the default embedding model
(`qwen/qwen3-embedding-8b`, 4096 dimensions) with Voyage rerank-2.5. Cosine
scales differ between embedding models. Other configured models keep only the
per-passage cutoff.

**Output.** Additive, `responseVersion` stays 2. Every search response carries
`found`. When `results` is empty, `found` is `false` and `reason` says why:
`no_relevant_passages` (search ran; the rule abstained or no passage passed the
cutoff) or `empty_index` (the prepared snapshot has no passages and no provider
was called). PRD amendment A9 records the contract.

**Data.** Calibration used only development questions: every evaluation
question observed so far, d01–d30, h01–h50 and f01–f50 (130 questions, 26
unsupported), with their frozen labels. For 47 f questions, the recorded fresh
run responses were replayed offline through the current search code, which
reproduced every recorded rerank score. f16, f31 and f47 failed in that run, and
all 80 d and h questions had no recorded rerank scores, so those 83 searches
were run again on the same prepared corpus, before U8. Expansion failures fell
back to searching without expansion (f31 needed it); U8 now drops only the
invalid variants instead. Billed cost: $0.058, plus 50 aborted hedged query
embeddings with unknown bills. The per-question values are in
[abstention-calibration.json](evaluation/abstention-calibration.json).
`bun scripts/retrieval-eval/abstention-fit.ts` reads them offline and prints
every count, threshold and interval quoted below.

**Features compared.** Each was fitted by minimizing the unsupported-nonempty
rate plus the answerable-lost rate over a fixed grid (lift by 0.0025, scores by
0.005), taking the lower median of tied thresholds; the script header states
the exact grid and tie rule.
"Lost" means an answerable question whose results become empty (103 answerable
questions had results before; f23 already returned none). Counts are
unsupported nonempty of 26, answerable lost of 103.

| Feature                           |      Fitted | In-sample | Leave one project out | Leave one question set out |
| --------------------------------- | ----------: | --------- | --------------------- | -------------------------- |
| Best rerank score                 |       0.635 | 3, 1      | 3, 7                  | 5, 8                       |
| Gap between the best two scores   |       0.105 | 2, 36     | 6, 29                 | 11, 27                     |
| Best score minus median candidate |       0.285 | 3, 2      | 4, 4                  | 5, 8                       |
| Lift over best cosine             |      0.0675 | 0, 6      | 2, 5                  | 3, 5                       |
| Lift, or confident score (two)    | 0.07, 0.815 | 0, 2      | 1, 3                  | 3, 4                       |

Agreement between the lexical and vector lists did not help. The best
reranked passage was in both original top-eight lists for 12 of the 13
unsupported questions that returned results, and for 85 of 103 answerable ones.
Near-misses share the words and topic of the passage they nearly match.

For the two-threshold rule, the cross-validated rows refit both thresholds on
each training fold (lower median of tied lifts, then of the confident scores
tied at that lift). On all data the fit gave a lift of 0.07 and a confident
score of 0.815. That score sits 0.008 above the highest unsupported score (f50,
0.807), so the rule uses 0.85 instead. It costs two more answerable questions
in-sample (d11, h29) and leaves a margin.

The chosen rule (0.07, 0.85) keeps 0 of 26 unsupported and loses 4 of 103
answerable questions. By set: d loses 1 of 26 answerable (d11, an identifier
question) and keeps 0 of 4 unsupported; h loses 2 of 39 (h29, h30) and keeps 0
of 11; f loses 1 of 38 (f02) and keeps 0 of 11. Before the rule, 13 of the 26
unsupported questions returned results, including h40 and h42 in the older
sets.

Leaving out the f set is the hardest case: trained on d and h only, which have
no near-misses, the rule kept 3 of the 11 f near-misses. The rule now includes
the f near-misses, but a new held-out set whose near-misses are harder than f's
could still exceed the gate.

**Quality.** Re-scoring the fresh evaluation with the rule (abstained answerable
questions score zero, recorded failures stay failures; the evaluator's paired
bootstrap, seed 20260905, 2,000 samples):

| Check                | Recorded                | With the rule           |
| -------------------- | ----------------------- | ----------------------- |
| useful@8 vs baseline | +0.231 (0.077 to 0.385) | +0.205 (0.026 to 0.385) |
| nDCG@8 vs baseline   | +0.283 (0.163 to 0.399) | +0.276 (0.152 to 0.396) |
| Identifier useful@8  | 0.556 (baseline 0.444)  | 0.556 (baseline 0.444)  |
| Unsupported nonempty | 10 of 10 completed      | 0 of 11 (f47 rerun)     |

This is in-sample: the f questions helped choose the rule. Only a new frozen
held-out evaluation can confirm it (U1).

Alternatives not chosen:

- A higher single rerank cutoff: emptying every unsupported question needs
  0.81 on the grid, which loses 39 answerable questions, 4 of them identifier
  questions.
- A higher lift alone (0.08): no unsupported results, but 8 answerable
  questions lost, two of them identifier questions.
- Keeping all results and leaving the judgement to the agent: the agent cannot
  tell a near-miss from an answer, and the release gate counts it as a failure.

## Abstain less: recall-first lift threshold (2026-12-03)

Recalibrates the [abstention rule](#abstain-when-the-notes-do-not-answer-2026-12-03)
after dog-fooding. On a Polish personal-knowledge repository of terse bullet
notes, 2 of 5 real queries came back `found: false` although a note line
answered them. The owner's stance: a missed answer costs more than a weak extra
result, because the agent can read and discard the weak result. Abstain only
when the results are clearly unrelated. Unsupported questions should still
mostly come back empty.

**Rule.** Search returns no passages unless the best rerank score is at least
`0.85`, or at least **`0.025`** (was `0.07`) above the best cosine of the
original question. A non-empty response now carries `confidence`: `high` when
the best score is at least 0.85 or the lift is at least 0.07 (the old rule),
`low` when only the new margin kept it, and `unrated` for embedding models the
rule is not calibrated for. In code: `ABSTENTION`, `abstains()` and
`confidence()` in `src/search.ts`.

**New data.** The owner's notes stay private, so
[dogfood-pl](evaluation/dogfood-pl/README.md) is a synthetic stand-in: 13 note
files in Polish with some English, about products, deploys, people's feedback
and decisions, preferences and infrastructure. It has 65 short conversational
queries, mostly Polish: 45 answerable (with "co X mówił o Y" phrasing and close
analogues of the two failures), 15 near-misses and 5 unrelated questions. The
same facts exist in two layouts: `notes` (headed sections) and `notes-flat` (one
running bullet list per file, with filler, so one passage mixes many notes).
Each question ran once on each layout, and g01–g50 ran again on the extended
corpus. The captures used the product search with abstention and the cutoff
turned off (`scripts/retrieval-eval/abstention-capture.ts`). They were reduced to
[abstention-recall.json](evaluation/abstention-recall.json). The g captures
reproduced the recorded run's decisions exactly: g01, g11 and g38 empty, and all
11 unsupported questions empty. Billed cost: $0.0951 (`usage.cost`), including the five `prepare`
runs. Another 91 request attempts have no bill: they are mostly hedged query
embeddings, cancelled once the backup answered.

**Why the old rule failed.** In the Polish notes the lift signal still
separates answers from unsupported questions. The area under the curve is 0.96
for headed notes and 0.90 for flat notes, against 0.99 on the development set.
The thresholds were the problem:

- The confident score almost never applies. A best score of 0.85 or more
  covered 7 of 45 answerable notes questions (3 of 45 flat), against 50 of 104
  development and 23 of 39 g questions. The median best score of an answerable
  question is 0.79 (0.76 flat), against 0.90 on g. Nearly every notes question
  rests on lift alone.
- The unsupported questions sit closer. Their median lift is −0.04 (−0.03
  flat), against −0.12 on the development set. A threshold of 0.07 then falls
  inside the weak answers. The questions it emptied were short (3 or 4 words:
  "czemu nie kubernetes", "jak parzę kawę"), with one 7-word exception.
- Cosine scale is not the cause. Cosines are lower on the notes (median best
  0.58, 0.51 flat, against 0.69 on g), which raises lift. It does not lower it.
- Flat bullet lists hurt precision more than recall. They lower both scores,
  and the median answerable lift is 0.23 against 0.19 with headed sections. But
  four near-misses ("co Marek mówił o licencjach") lift by 0.15–0.18 in the flat
  layout, because one passage holds both the name and the topic. No lift rule
  rejects those.

Lexical evidence did not help. In the uncertain band (lift −0.06 to 0.025),
three near-misses had the keyword list's best passage on top (u12, u14, g47),
and only three answers fall in the band at all.

**Fit.** The confident score stays at 0.85: the highest unsupported score seen
anywhere is 0.810 (g44). Fitting it as well chose 0.63, which returns results
for 6 of 11 g questions. The lift threshold was fitted on d, h, f, `notes` and
`notes-flat`. The objective was 2 × (answerable questions that lose all results ÷
answerable questions above the cutoff) + (unsupported questions with results ÷
unsupported questions). g was only checked. Any weight from 1.5 to 8 gives
0.025; 10 gives 0.0075. Weight 1 gives back 0.0675, close to the old rule. Fitted on the
development sets alone, the rule stays at 0.07 and loses 9 of 90 notes answers:
that data had almost no weak non-English answers.
`bun scripts/retrieval-eval/abstention-recall-fit.ts` prints every number here.

| Set (answerable empty, unsupported nonempty) | Lift 0.07 (before) | Lift 0.025 (after) |
| -------------------------------------------- | ------------------ | ------------------ |
| d                                            | 1/26, 0/4          | 0/26, 0/4          |
| h                                            | 2/39, 0/11         | 0/39, 0/11         |
| f                                            | 2/39, 0/11         | 1/39, 3/11         |
| g (check only)                               | 3/39, 0/11         | 1/39, 1/11         |
| notes                                        | 5/45, 1/20         | 2/45, 1/20         |
| notes-flat                                   | 4/45, 4/20         | 2/45, 5/20         |

g11 and g38 are answered again, both with grade-2 evidence in the top eight.
g44 now returns results: its top excerpt says the native credential store
"will become the default" without naming a release. That is on topic and not
misleading. The reviewers had marked every comparable rendering not
misleading. The f leaks are f45, f48 and f50, the near-misses that U15 was
fitted to reject.

Of the questions the new rule answers, 216 answerable and 5 unsupported are
`high`, and 11 answerable and 5 unsupported are `low`. A `low` result is wrong
about a third of the time, so the agent should check it.

**Quality.** Useful@8 and nDCG@8 can only rise, because ranking is unchanged
and only empty responses gain results. Deltas are against the recorded
baseline (paired bootstrap, seed 20260905, 2,000 samples). g questions the old
rule answered keep their reviewed metrics. g11 and g38 are scored from their
label evidence units; unreviewed novel excerpts count as 0, which makes the
result a lower bound.

| Set        | Useful@8 before → after           | nDCG@8 before → after             |
| ---------- | --------------------------------- | --------------------------------- |
| f          | 0.590 → 0.615 (Δ +0.205 → +0.231) | 0.529 → 0.535 (Δ +0.276 → +0.283) |
| g          | 0.692 → 0.744 (Δ +0.359 → +0.410) | 0.419 → 0.437 (Δ +0.205 → +0.222) |
| notes      | 0.889 → 0.956                     | 0.861 → 0.927                     |
| notes-flat | 0.911 → 0.956                     | 0.878 → 0.922                     |

**What it does not fix.** "jak zrobić rollback lumo.dev" (p37) is still empty in
both layouts, with a lift of +0.01 and −0.03, and so is g01 (−0.02). The
synthetic analogues of the two real failures (p01, p02) were answered under both
rules, so they do not reproduce the owner's misses exactly. p37 is the closest
reproduction. A threshold of −0.03 would answer p37 and g01. It would also
return results for 4 of 11 g unsupported questions, beyond the frozen held-out
gate (at most 1), and for 9 of 20 flat-notes ones. Every weight up to 8 prefers
0.025. If the owner's real queries still come back empty, the next step is the
notes layout (see roadmap U18), not a lower threshold.

The g set has now been observed twice and informs this choice, so it is
development data from here on. Only a new frozen held-out evaluation can
confirm the rule (U1).

## Cache every paid call, and estimate before spending (2026-12-03)

The third held-out evaluation recorded $0.93 against its caps, $0.59 of it for
an aborted attempt. Those were cap charges, not bills: the stock baseline
reports no usage, so it was charged its full frozen reservations. The provider
billed about $0.042 for the completed run and at most $0.01 for the aborted
one. Rerank and expansion are nearly all of a search's bill; embeddings are a
fraction of a cent per run. Search cached nothing, and `prepare` reused vectors
only inside one index, so a new worktree, a rebuilt index or a rerun of the
same questions paid again.

**Cache.** Every paid call goes through a `fetch` wrapper
(`src/paid-cache.ts`) in front of OpenRouter. It is persistent and
content-addressed: embeddings by model, requested dimensions and input hash,
per input; expansion by model, prompt version and question hash; rerank by
model, question hash and the ordered document hashes. The prompt version is the
hash of the whole request with the question removed, so any change to the
prompt, schema or parameters is a miss without a hand-maintained version
number. Only well-formed successful responses are stored. The wrapper sits
under the product's parsers, so a hit feeds them the same values: the stored
response body for expansion and rerank, and the float32 vector for embeddings,
which the parser rounds to float32 anyway. Ranking cannot change, and
`test/replay.test.ts` proves it against output recorded on v0.1.2. Entries are
written atomically and synced as each call completes, so an interrupted run
keeps what it paid for. Corrupt entries are ignored and refetched.

**Location and opt-out.** The cache is per user, not per worktree, so all
worktrees and index rebuilds share it: `$XDG_CACHE_HOME/iglo.memory`, else
`~/.cache/iglo.memory` (`~/Library/Caches/iglo.memory` on macOS).
`IGLO_MEMORY_CACHE_DIR` moves it and `IGLO_MEMORY_CACHE=off` disables it.
These are environment variables, not flags, because the command and flag list
is fixed (PRD §11) and the setting belongs to the user, not the repository. The
index is unchanged: it stays a self-contained snapshot that can be committed.

**Preflight and cap.** `prepare` counts and prices the uncached remainder
before it resolves the key or sends anything, and fails with
`COST_CAP_EXCEEDED` above `IGLO_MEMORY_PREPARE_MAX_USD` (default $1.00, about
25 million Qwen tokens, far above a 10,000-passage project). Prices are the
highest OpenRouter listed for each model on 2026-12-03, hard-coded so the
estimate needs no network; an unlisted model is priced above every listed one.
Search has no cap: one search costs under $0.001.

**Bad documents.** A document whose passage exceeds the input limit, or that the
provider rejects as invalid input, is skipped and reported in
`skippedDocuments`; the rest of the run proceeds. Before, one such input failed
the whole run after earlier batches had been paid for. A rejection counts as a
bad document only when the provider accepts other inputs in the same run.
Otherwise a deprecated model or a malformed request would skip every document
and publish an empty index, so `prepare` fails and the previous snapshot
stays. The chunker already
splits blocks to fit, so this is a defence, not an expected path.

**Cost in output.** `prepare` and `search` report `cost` from the provider's
`usage.cost`, with cached and paid calls per call type. A request whose bill
cannot be read (a failed or aborted hedge request) is counted, not guessed.

Alternatives not chosen:

- Caching inside the index: a fresh worktree, an evaluation's fresh storage or
  `gc` would lose it.
- Caching parsed results instead of responses: a parser change (such as U8)
  would then need its own cache version, and replay would no longer exercise
  the parser.
- Keying expansions by a manual prompt version: easy to forget to bump.
- Deduplicating in-flight requests: it would turn the search embedding hedge
  into a wait on the same slow request.

## Open questions: relax the lift rule (2026-12-03)

**Problem.** After the recall-first recalibration, the owner reran their real
queries on a private real-world Polish notes corpus (16 queries). 13 were
found and 1 unsupported question was correctly empty. The other 2 still came
back `no_relevant_passages`. Both were open questions that describe a topic
("how does X look", "what are the rules for X"). Their keyword rephrasings
found the same note.

**Trace.** A full trace of both searches (expansion, every candidate list,
fusion, rerank, chunking) shows that no stage before abstention lost the
answer. Expansion bridged the wording, and the answer passage was in the top
two of the original vector list and in every generated list. It ranked first
after rerank, with a score above 0.7, well above the 0.4355 cutoff. The answer
passages were short sections, so chunking was not the cause. Abstention
dropped both: their best cosines were above 0.7 as well, so both lifts were
negative (between −0.07 and 0), below 0.025. A question that is the
topic itself ("how does X look", "what are the rules for X") has a high cosine
to the passage that answers it. The reranker then has no room to rise above
that cosine.

**Why lift alone cannot fix it.** Held-out near-misses sit at the same place.
g42 scores 0.782 with a lift of −0.063, and g46, g47 and g49 sit at −0.020 to
−0.021. Their best passage is also the top cosine passage, and the gap to the
second rerank score is similar. A lift of −0.062 for every question would let 5
of 11 g unsupported questions return results, against a gate of at most 1. No
recorded score feature separated the two groups. Those features are the second
and median rerank score, the best passage's own cosine and vector rank, and
whether the top cosine passage is a title-only lead chunk. What differs is the
question. All but one of the unsupported questions in the uncertain band on g,
f, h and d ask for one specific value (which release, how much memory, the
maximum size), and an on-topic passage can lack that value. The one
exception, f46, asks how uv resolves lockfile merge conflicts. An open question
asks for a description, a procedure or a reason, and an on-topic passage is
its answer.

**Rule.** `src/question.ts` marks a question as open by its opening words,
after removing diacritics (ł becomes l), so "jak dlugo" and "jak długo" match
alike.

- Polish: `jak …`, except quantities (`jak długo`, `często`, `dużo`, `mało`,
  `daleko`, `szybko` and similar) and names or literal values
  (`jak się nazywa`, `jak nazywa się`, `jak brzmi`, `jak ma na imię`). Also `czemu`,
  `dlaczego`, `po co`, `opisz` and `wyjaśnij`. `jakie są`, `jakie mamy` and
  `jakie obowiązują` count only when no value noun follows (`hasła`, `klucze`,
  `IP`, `porty`, `wersje`, `ceny`, `koszty`, `numery`, `limity`, `daty`,
  `terminy`, `loginy`, `dane logowania`).
- English: `how do/does/did/can/could/should/would/to/is/are/was/were …`,
  except `how much/many/long/large/big/often/old/fast/far/high/small/soon`.
  Also `why`, `what does … look like`, `describe` and `explain`.
  `what are/were` counts only when no value noun follows (credentials, passwords,
  keys, tokens, IPs, addresses, ports, versions, prices, costs, numbers,
  limits, dates, deadlines), optionally after one modifier ("our API keys").
- `jakie ma …` ("jakie ma IP serwer") is not open: it asks for one attribute
  of one thing.

Every other question keeps the 0.025 lift. An open
question needs a lift of at least `openLift`, −0.0875. The confident score
(0.85) and the cutoff are unchanged. An open question kept below the strong
lift (0.07) is still `confidence: "low"`. The match is deliberately narrow. A
question it misses keeps the stricter rule, so the detector can only make
search abstain less for the forms it names. The rule reads only the question, the
rerank scores and the original question's cosine, so a change of expansion
model (U20) leaves it as calibrated.

**Fit.** `scripts/retrieval-eval/abstention-open-fit.ts` fits `openLift`
offline from the recorded scores, with the objective and weight (2) of the
recall-first fit, on d, h, f, `notes` and `notes-flat`. g is only checked.
Weights 1.5 and 2 give −0.0875, inside an optimal range of −0.0925 to −0.0825.
Weights from 3 up give −0.1675, which adds f46 (an open near-miss at −0.094).
Weight 1 gives 0.0475. Leaving out f moves the fit to −0.1675, and leaving out
both notes layouts moves it to 0.0725. Only the notes hold answerable open
questions in the band, so the threshold rests on few points. Both real misses
sit above −0.07. The nearest open unsupported questions sit just below the
threshold: f46 at −0.094, and one private question.

| Set (answerable empty, unsupported nonempty) | Before     | After      |
| -------------------------------------------- | ---------- | ---------- |
| d                                            | 0/26, 0/4  | 0/26, 0/4  |
| h                                            | 0/39, 0/11 | 0/39, 0/11 |
| f                                            | 1/39, 3/11 | 1/39, 3/11 |
| g (check only)                               | 1/39, 1/11 | 1/39, 1/11 |
| notes                                        | 2/45, 1/20 | 1/45, 1/20 |
| notes-flat                                   | 2/45, 5/20 | 0/45, 5/20 |
| private real-world Polish notes, 66 queries  | 4/55, 0/11 | 1/55, 0/11 |

The private set is the owner's 16 queries plus 50 written for this check: 40
natural Polish paraphrases and questions, and 10 unsupported questions, 6 of
them open (for example a deploy of a product whose deploy is not in the notes).
Every found answer has the expected file in its top eight, before and after.
Its queries, labels and traces stay outside the repository.

**Quality.** Ranking is unchanged, and no g, f, h or d question changes
state, so useful@8 and nDCG@8 on g (0.744, 0.437) and f (0.615, 0.535) are
the recorded values. On the synthetic notes, p37 ("jak zrobić rollback
lumo.dev") is answered in both layouts and p43 in the flat one. Useful@8 rises
from 0.956 to 0.978 (notes) and 1.000 (flat), and nDCG@8 from 0.927 to 0.950
and from 0.922 to 0.966.

**What it does not fix.** One private question (written for this check) is
still empty. It is not an open form, and its lift is just below zero. Lowering the
base lift to reach it would return results for 4 more synthetic unsupported
questions (3 under headings, 1 flat), so it stays. Questions that put the topic before the
question word, like "deploy X — jak wygląda?", are not detected and keep the
strict rule. The detector covers Polish and English only. g has been observed
before, so a new frozen held-out set (U1) is still the only confirmation.

## Turn query expansion off (2026-12-03)

Roadmap U20. `openai/gpt-5.6-luna`, the expansion model, is being deprecated.
Expansion was about a third of each search's bill and most of its latency, and
rerank about two thirds. The question was which model replaces it, and whether
either paid stage earns its cost. Full numbers:
[model replacement results](evaluation/model-replacement-results.md).

**Expansion off.** With expansion off, search embeds the original question,
fuses its vector and BM25 lists and reranks the top 40 with the same reranker.
On g01–g50, useful@8 is unchanged and nDCG@8 is +0.005 against v0.1.5 (95%
interval −0.000 to +0.012). Every answerable-empty and unsupported-nonempty
count is unchanged on g, both synthetic note layouts and the private
real-world Polish notes corpus (66 queries), and the expected file is in the
private top eight as often (0.994 of answers, against 0.989). Search p95 falls
from 4.6–5.1 s with gpt-6-luna expansion to 0.7 s (v0.1.5's g run: 7.9 s per
search process), and the bill per search from $0.00072 to $0.00050. It also removes a failure
mode: in the v0.1.5 measurement one of 50 searches failed with
`EXPANSION_FAILED`.

Why it adds nothing here: the reranker reads at most 40 fused candidates. Five
of the six evaluated corpora have under 300 passages, so the original
question's lists already put the answer in the pool, and the reranker, not the
pool, decides what is shown. Expansion changed the top eight on 17 of 50 g
questions, all in the larger uv and Fastify corpora, without changing what
was useful.

**Expansion only where it helps.** No rule was found, because no evaluated set
shows a question that expansion helped: every abstention outcome, and every
g useful@8 grade, is the same with and without it. A rule needs such questions to
learn from. If a larger corpus (thousands of passages) shows answers falling
out of the top 40, measure expansion there (see
[model replacement](model-replacement.md#turning-expansion-back-on)).

**The pinned expansion model.** The code stays, with a vetted setting to turn
it back on: `openai/gpt-6-luna` with reasoning `none`. From 17 candidates
screened on 48 public questions, it had the fewest literal-check drops (1 of
214 variants after the prompt change), a 1.4 s p95 and $0.000095 per call,
less than half of gpt-5.6-luna at `low` ($0.00022). On the full sets it
changes no abstention outcome and leaves useful@8 and nDCG@8 within noise
(+0.0006). Four providers serve it. Of the other finalists, DeepSeek V4.1
Flash (37 providers) and Tencent Hy4 Flash (4) drop more variants and have a
slower tail; see the results.

**Rerank stays, on `mongodb/rerank-2.5`.** Rerank off fails every gate: g
nDCG@8 −0.036 (interval −0.074 to −0.005), and every unsupported question
returns results on every set (11/11, 20/20, 20/20, 11/11), because the
abstention rule reads rerank scores. Five other rerankers were measured with
expansion off, each with its own cutoff and abstention thresholds fitted on
all four sets. None passes:

- `mongodb/rerank-3-lite` and `mongodb/rerank-2.5-lite` cost 40% of rerank-2.5
  but leave 3–4 of 55 private answerable questions empty (gate: at most 1)
  and score lower on g useful@8;
- `cohere/rerank-5-fast` returns results for 3 of 11 g unsupported questions
  (gate: at most 1);
- `mongodb/rerank-3` (same price) leaves 4 of 39 g and 3 of 55 private
  answerable questions empty;
- `cohere/rerank-5-pro` (same price, slower) keeps g but leaves 3 of 45
  synthetic answerable questions empty in each layout.

`voyageai/rerank-2.5` is an unlisted legacy alias of the listed
`mongodb/rerank-2.5`: all 50 g reranks return the same order and scores under
both IDs. The product now sends the listed ID. `retrieval.model` still accepts
the old one (`LEGACY_RERANK_MODELS`). The cutoff and abstention thresholds are
unchanged: refitted on the four sets they reproduce the shipped counts.

**No gatekeeping.** Search never filters or withholds content. A password, an
IP or any other value in the notes is returned like any other text, and an
empty result means only that the notes lack it. The expansion prompt's
password example used to read like a refusal ("do not replace password with
credential management"); it now says why the hypothetical passage stays empty
(it would have to invent the value) and that keyword variants keep the word
password. `test/no-gatekeeping.test.ts` indexes notes with a fake password and
IP and checks that search returns both. The README and how-it-works no longer
suggest that content is filtered.

**Pinning.** `src/config.ts` holds every model as an exact listed ID:
`DEFAULT_RERANK_MODEL`, `EXPANSION_ENABLED`, `EXPANSION_MODEL`,
`EXPANSION_EFFORT`. The paid-call cache keys expansions by the whole request
and reranks by model, so the changes cannot reuse an old answer.
`retrievalRevision` is now `qwen-voyage-v3`, and search reports
`expansion.status: "off"`. [Model replacement](model-replacement.md) is the
procedure for the next change.

Alternatives not chosen:

- Keep expansion on with gpt-6-luna: equal quality for 15% more per search and
  about 2 s more at p50, with one more provider dependency.
- A cheaper reranker: every candidate fails a gate; rerank-2.5 is the only
  one that passes.
- Keep `voyageai/rerank-2.5`: an unlisted alias can disappear without notice.

Limits: excerpts the held-out review never graded count as grade 0 in the
g scores. That works against any variant that shows new excerpts, so a
variant's loss may be overstated, never its gain; no decision depended on
them, so none were graded. g has been observed before, and the threshold
fits use the same sets they are checked on; the leave-one-set-out checks in
the results show how far they move. A new frozen held-out set (U1) is still
the confirmation.

## Permission and how-to questions (2026-12-03)

Roadmap U22. **Problem.** Two dog-food misses on the owner's private
real-world Polish notes corpus returned `no_relevant_passages`, although a note
answers each. On v0.1.5, 8 of 10 fresh queries were answered, and the miss was
a permission question ("may I deploy site X", in Polish). On v0.1.6 the miss
was a how-to question ("how to deploy site X", in Polish), answered by the same
note.

**Trace** (expansion off, as shipped). In both, no stage before abstention
lost the answer. The answer passage was first in the vector list and first
after rerank, well above the 0.4355 cutoff: 0.724 for the permission question
and 0.687 for the how-to one. Each question's best cosine was higher still,
0.784 and 0.794, to the same passage, so the lifts were −0.060 and −0.107. The
permission question was not an open form, so it needed the strict 0.025. The
how-to question is open ("jak" and a verb), but −0.107 is below the open lift
(−0.0875). A question that names the topic of its answer has a high cosine to
that passage. The reranker scores the passage lower, because a rule or a
setup note never says "yes, you may" or "do it like this" in the question's
words.

**Data.** The private set now has 119 queries: the earlier 66, both owner
misses, and two new classes, each with Polish and English variants. The
yes/no class has 22 answerable questions (14 permission forms) and 9
unsupported ones. The how-to class has 16 answerable questions and 6
unsupported ones. Both synthetic layouts gain 16 answerable and 6 unsupported
yes/no questions (`slice: "yes-no"`), and 12 answerable and 5 unsupported
how-to questions (`slice: "how-to"`). Under v0.1.6's rule, 3 of the 22 yes/no
answers and 2 of the 16 how-to answers are empty. All five ask about the note
behind the owner's misses. Their lifts are −0.152 to +0.001, and their best
rerank scores are 0.622 to 0.724.

**Why a topic score, not a lower lift.** Unsupported open questions sit at the
same lifts. "How does product Y deploy", for a product whose deploy is not in
the notes, has a lift of −0.093 and a best score of 0.601. So no lift
threshold separates the two groups. The best rerank score does. Among open and
permission questions, every unsupported one with a lift below the thresholds
has a best score of at most 0.601. Every answer it would gain scores 0.622 or
more. So an open or permission question keeps its results when its best
rerank score is at least `topicScore`, 0.61, whatever its lift. Below 0.61 the
lifts apply as before: −0.0875 for open questions and 0.025 for everything
else. On every set, any value from 0.602 to 0.622 gives the same counts, and
0.61 is the middle of that gap. Above it, a lift floor would change nothing:
no unsupported open or permission question on any set, the older d, h and f
calibration sets included, scores 0.61 with a lift below the thresholds. A
floor of −0.12 would still answer both owner misses, but it would leave one
private answer (lift −0.152) empty. The U21 open near-miss f46 scores 0.528.
Specific questions keep the strict rule. Held-out near misses for one value
(g42, g46–g49) score 0.70 to 0.78 with lifts just below zero. A floor for
them would return results for 5 of 11 g unsupported questions.

An earlier revision of this change gave permission questions the open lift
from a best score of 0.6 up. The topic score replaces that. A permission question below
0.61 now needs the strict lift; none of the measured questions was in that
band.

**Rule.** `questionKind` in `src/question.ts` returns `open`, `permission` or
`specific` from the opening words, after removing diacritics. Open forms are
unchanged ([open questions](#open-questions-relax-the-lift-rule-2026-12-03)),
so "jak deployować X" was already open. Permission forms:

- Polish: `czy`, a modal (`wolno`, `można`, `mogę`, `możemy`, `mam`, `mamy`,
  `muszę`, `musimy`, `trzeba`, `należy`, forms of `powinien`/`powinna`), at
  most two short words (`mi`, `nam`, `się`, `sam`, `też`, `już`…) and an
  infinitive (a word ending in -ć): "czy wolno mi deployować", "czy mam pisać".
- English: `can`, `may`, `must`, `should` or `shall` followed by `I` or `we`;
  `am I` or `are we` followed by `allowed`, `permitted` or `supposed` and `to`;
  `is it ok/okay/fine/allowed/safe to`; `do I/we need to` and `do I/we have
  to`. Then a verb.

These are specific, not permission questions:

- a modal with a noun: "czy mam hasło do X", "czy mamy klucz API", "do I need
  the API key";
- a verb followed by a value noun from the open rule's list, after at most one
  other word: "czy trzeba podać PIN", "can I get the password", "should I use
  port 5432". The list now includes PIN;
- the third person: "czy może to być DNS", "czy agent może X";
- a yes/no question about a fact: "czy lumo.notes ma telemetrię", "is the panel
  public".

Open forms take precedence ("how should we name branches" stays open). A
result kept by the topic score below the strong lift is `confidence: "low"`.
A rule without `topicScore` (older fitted rule files) uses the lifts alone.
`variant-fit.ts` does not fit `topicScore`. It copies the shipped value, lists
it under `unfitted` in the rule file and prints a warning, because 0.61 is on
the scale of `mongodb/rerank-2.5`
([model replacement](model-replacement.md)). `retrievalRevision` stays
`qwen-voyage-v3`, because it names the models and stages, not the thresholds.

| Set (answerable empty, unsupported nonempty) | v0.1.6     | After      |
| -------------------------------------------- | ---------- | ---------- |
| g                                            | 1/39, 1/11 | 1/39, 1/11 |
| notes                                        | 2/73, 2/31 | 2/73, 2/31 |
| notes-flat                                   | 1/73, 8/31 | 1/73, 8/31 |
| private real-world Polish notes, 119 queries | 6/93, 0/26 | 1/93, 0/26 |
| of which the earlier 66                      | 1/55, 0/11 | 1/55, 0/11 |
| of which the yes/no class                    | 3/22, 0/9  | 0/22, 0/9  |
| of which the how-to class                    | 2/16, 0/6  | 0/16, 0/6  |

All counts use expansion-off captures with the shipped reranker. The new
synthetic and private questions were captured for this change, on a fresh copy
of the private notes. d, h and f (older calibration scores) are unchanged too.
Every found private answer has an expected file in its top eight. No g
question changes state, so g useful@8 (0.692) and nDCG@8 (0.424, both with
ungraded excerpts as 0) are unchanged, a paired delta of 0. The remaining
private miss is the earlier one: not an open or permission form, with a lift
of −0.013. The private queries, labels and traces stay outside the
repository. The captures billed $0.085.

**No gatekeeping, on the default path.** `test/no-gatekeeping.test.ts` used to
pass its own empty expansion, a term-match reranker and the rule, so it did
not test what ships. It now prepares and searches with the default embedding
model and no replaced stage, so expansion and abstention are the product
defaults. The real embedding and rerank clients talk to a stub provider that
reproduces score shapes measured on real notes:

- a passage that holds the asked password or IP scores well above its cosine;
- a permission rule or a deploy note scores below its cosine, as in both
  dog-food misses;
- near misses score low.

The test checks that the password, the IP, the rule and the deploy note are
returned, that three near misses are empty, and that no chat request is sent.
It fails if the topic score is removed.

`scripts/retrieval-eval/abstention-capture.ts` ran expansion whenever no
variant was set, although the product turned it off in U20. An unset variant
now runs the product's own stage.

**What it does not fix.** The topic score rests on few points: one unsupported
question at 0.601 and answers from 0.622. A near miss that the reranker scores
above 0.61 would now return results. Only the opening words count, in Polish
and English only.

## Polish-aware lexical search (2026-12-03)

Roadmap U23. **Question.** A survey of 16 agent-memory and retrieval tools
found that every tool with a score floor lets lexical evidence override it,
and none handles Polish morphology. It proposed, in order: (1) a strong
lexical match keeps low-confidence results instead of abstaining; (3) a
Polish-aware BM25 leg; (5) abstention profiles per question class; (6) a
passage first in both retrieval lists is protected from abstention. Our own
captures showed the remaining false empties are abstention, not recall: the
answer is usually the best-reranked passage. This change measures all four
on the existing sets, ships (3), and ships no abstention change, because no
override passes the gates.

**Enabling step.** `abstention-capture.ts` already recorded each
candidate's vector rank, BM25 rank and BM25 score. It now also records how
many of the question's content terms the passage holds as a word or a stem
(`matchedTerms`, out of `contentTerms`). Any override built from these can be
fitted offline at no cost: `scripts/retrieval-eval/abstention-veto-fit.ts`
reads captures only.

**Lexical leg.** `src/lexical.ts`, BM25 over body, headings and path as
before, with three changes to the query side:

- Words that frame a question rather than name its topic are dropped from
  the BM25 query: Polish question words, modals, pronouns, particles and
  prepositions (czy, mogę, wolno, jak, się, mi, po…) and their English
  counterparts (how, can, should, the…). In a small, terse corpus they have a
  high IDF and pull in unrelated bullets. If nothing else is left, they stay.
  They match as written, and Polish ones also typed without diacritics,
  except where that spelling is a name or a term: `mają` is dropped but the
  name Maja is not, `są` but not SA. English `it`, `may`, `will` and `us` are
  not on the list. Words in backticks and command-line flags (`-u`,
  `--force`) are always kept.
- Each remaining word also matches other words with the same first six
  letters (diacritics removed), at half weight: `deployować`, `deployuje`,
  `deploymentu` and `deploy` meet at `deploy`, `Paragonu` and `Paragon` at
  `parago`. The word as written never scores twice. This is a prefix, not a
  Polish stemmer, which would need a dictionary.
- A word that neither finds in any field matches up to three vocabulary
  words that share at least half of its character trigrams (Dice), at 0.3
  times their similarity: `autodeploy` for `deploy`. Only the first four
  such words of a question get this fallback, and never an identifier (a
  word with a digit, `_` or `.`): `v0.1.6` is no match for `v0.1.9`, nor
  `E_AUTH_403` for `E_AUTH_404`.

Stems and trigrams are derived from the stored postings at query time, so
the index format and `lexicalProfile` (`identifier-bm25-v1`) are unchanged:
**no rebuild is needed**. A test checks that an index prepared before the
change scores with stems, and the replay fixture's prepare output and
snapshot hash still match v0.1.2. `RETRIEVAL_REVISION` is `qwen-voyage-v4`,
because the candidates sent to the reranker change.

Cost: search parses the snapshot on every call, so nothing derived from the
vocabulary is cached. Each search lists each field's vocabulary once. The
stem leg skips a term unless its first letter and its first six folded
characters start a wanted stem. The trigram fallback runs only when a word
matches nothing. It scans the vocabulary once for all its words, folding
each term character by character into a reused buffer. A 64 KB bitmap rules
out most trigrams before a lookup, and a term stops once its remaining
trigrams cannot reach a third of the word's. The first version built and
kept trigram sets for the whole vocabulary on every such search.
`scoreLexical` alone, synthetic vocabulary (`IGLO_BENCH_LEXICAL`, [verification](verification.md)), median
of 7 runs, Bun 1.4.2. Peak RSS includes the parsed index, about 115, 215 and
650–685 MB at the three sizes:

| Vocabulary | Words matching nothing | Before         | After          |
| ---------- | ---------------------- | -------------- | -------------- |
| 20,000     | 1                      | 28 ms, 201 MB  | 3.6 ms, 115 MB |
| 20,000     | 20                     | 92 ms, 319 MB  | 8.5 ms, 122 MB |
| 80,000     | 1                      | 124 ms, 553 MB | 16 ms, 214 MB  |
| 80,000     | 20                     | 413 ms, 674 MB | 29 ms, 249 MB  |
| 400,000    | 1                      | 673 ms, 2.5 GB | 93 ms, 736 MB  |
| 400,000    | 20                     | 2.0 s, 3.4 GB  | 155 ms, 889 MB |

Of the 16 ms at 80,000 terms, about 11 ms is the fallback and the rest is the
stem leg; with 20 words the fallback stays at about 11 ms (four words get it)
and the stem leg takes the rest. The full search benchmark (10,000 chunks,
4,096 dimensions, a small vocabulary) is unchanged: median 463 ms before,
465 ms after.

Effect on the BM25 list alone (rank of the first passage holding the answer;
MRR over the top 40; private: the best-reranked passage from an expected
file):

| Set                                         | In top 1 | In top 8 | MRR@40        |
| ------------------------------------------- | -------- | -------- | ------------- |
| notes (73 answerable)                       | 44 → 59  | 63 → 73  | 0.689 → 0.882 |
| notes-flat (73)                             | 31 → 49  | 65 → 73  | 0.610 → 0.823 |
| private real-world Polish notes corpus (92) | 25 → 28  | 60 → 75  | 0.395 → 0.474 |
| g (39)                                      | 18 → 20  | 29 → 29  | 0.561 → 0.604 |
| f (39)                                      | 22 → 23  | 34 → 35  | 0.665 → 0.690 |

Each part adds to it. On the private set, filler removal alone lifts the
answer into the BM25 top 8 for 11 more questions and the stem leg alone for 6.
On the synthetic layouts the stem leg does most (notes-flat top 1: 31 → 42
alone, 31 → 35 for filler removal alone), and the trigram fallback finds 3
more answers in the top 40 of each layout.

**End to end.** Real captures of every set with the new leg (expansion off,
`mongodb/rerank-2.5`), against v0.1.7's captures. Answerable empty and
unsupported with results are counts; useful@8 and nDCG@8 are over answerable
questions (g and f: the adjudicated reviews, ungraded excerpts as 0;
synthetic: evidence snippets, each one unit).

| Set                  | Answerable empty | Unsupported with results | useful@8      | nDCG@8                              |
| -------------------- | ---------------- | ------------------------ | ------------- | ----------------------------------- |
| g                    | 1/39 → 1/39      | 1/11 → 1/11              | 0.692 → 0.692 | 0.424 → 0.419 (−0.004, −0.013 to 0) |
| f                    | 1/39 → 1/39      | 3/11 → 3/11              | 0.615 → 0.615 | 0.534 → 0.534 (−0.000, −0.000 to 0) |
| notes                | 2/73 → 2/73      | 2/31 → 2/31              | 0.973 → 0.973 | 0.955 → 0.955                       |
| notes-flat           | 1/73 → 1/73      | 8/31 → 8/31              | 0.986 → 0.986 | 0.966 → 0.966                       |
| private, 119 queries | 1/93 → 1/93      | 0/26 → 0/26              | —             | —                                   |

The reranker decides what is shown, and the synthetic layouts have fewer
than 40 passages, so every passage is reranked either way. On the private
set an expected file is shown first for 90 of 92 answerable questions before
and after. Both dog-food owner queries (how to deploy, and may I deploy, one
site) are still answered from the right note, first. The g loss is one
question, g10. The new leg brings in the passage that holds the answer, and
the reranker puts it first. But its 400-character snippet ends one character
before the answer sentence, and the review graded that excerpt 0. The
reviewed answer that was first is now second. Choosing the snippet window by
stems too would fix g10, but it moves 139 of 400 g snippets and 122 of 400 f
snippets off the reviewed excerpts, so its effect cannot be measured without
a new review. It is not part of this change.

**Overrides (1, 5, 6): none passes.** After the new leg, the answerable
questions left empty above the cutoff are g01, p43, y03 (in both layouts) and
one private question. Every override was tried on the top passage (vector
rank, BM25 rank, BM25 score relative to the best, share of content terms
held), alone and per question kind:

- vector and BM25 rank both ≤ 1, 2 or 3 (6);
- BM25 rank ≤ 1 or 3 with at least 0.9 of the best BM25 score (1);
- at least 60%, 75% or all of the content terms (1);
- all of these limited to open questions, or to open and permission ones (5).

Each override that answers anything leaks unsupported questions. The best
answers p43 alone, and only when limited to open questions. It leaks two
private near-misses: how-questions about a product whose deploy and setup
are not in the notes. Their top passage is first in both lists and holds 55–63%
of their content terms, as p43's does. The private gate is 0 leaks. A rule
with four conditions could isolate p43, but one synthetic question cannot
justify it. A near-miss is lexically the same as its answer: the question
names the topic, and only the asked fact is missing. Lexical overlap cannot
see that. The U22 classes (`open`, `permission`, `specific`) and thresholds
stay as they are.

**What it does not fix.** The remaining empties are a diluted passage (p43:
the answer is one bullet in a long section), a yes/no question whose answer
passage ranks low in both lists (y03), and two questions for one value (g01,
one private question). Per-bullet passages (U18) come next. An answer judge
for the grey zone is the next step if empties remain after that. The
captures billed $0.287 (`usage.cost`); the key's usage rose by $0.297 in the
same period, including other use of the key.

**Tooling.** `variant-report.ts` scores the f set like g (with its own
`--fresh`, `--baseline` and `--review`). It reports useful@8 and nDCG@8 for
both synthetic layouts and lists the questions whose nDCG@8 changed against
the reference. The replay fixture is now `test/fixtures/replay.json`: its
searches were recorded again after this change, and its calls, prepare output
and snapshot still match v0.1.2.

## Index list items and table rows (2026-12-04)

Roadmap U18. **Question.** Notes are mostly lists. When the answer is one
bullet in a long section, the section's passage is diluted. The reranker
scores the passage below the abstention threshold, or below a passage that
only shares the topic. U23 showed that lexical evidence cannot rescue these
questions without leaking near-misses. Would scoring each bullet and table
row on its own help, and at what cost?

**What changed.**

- `chunkItems` (`src/chunks.ts`) derives items from each section passage.
  An item is one list item, with its continuation lines and nested lists, or
  one table row. A passage gets items only when it holds at least two. An
  item's embedding input is the passage's context (project, path, heading
  path), then a lead, then the item. The lead is the table's header row, or
  the first line of each list item it is nested in. Code blocks, frontmatter
  and thematic breaks are skipped, and so is an item with no letter or digit
  after its marker. A passage left with one item gets none. Items are a pure function of their
  passage: section passages and their chunker identity are unchanged.
- The snapshot is schema 3. Each item stores only its ID and vector. On load
  the store derives items again from their passages and requires an exact
  match, so a tampered or stale item is `INDEX_INVALID`. Items have their own
  BM25 statistics (`itemLexical`), over lead and item text.
- Search ranks items in their own vector and BM25 lists and fuses them as
  passages are fused. The reranker gets 32 fused passages and then the best
  items, 40 documents in all. The 32 start with the passages fusion
  guarantees, the top 8 of each list. A passage only one list found, such as
  an exact identifier BM25 ranks first, fuses below every passage both lists
  found, and a plain cut at 32 would drop it. When there are fewer items,
  the reranker gets more passages, so a corpus without lists reranks exactly
  what it did before.
- An item and its passage are one family, scored by the better of the two,
  and the passage is returned once. When an item scored better, the snippet
  must show it. The usual window is kept when it holds the whole item.
  Otherwise search takes the best window that holds it, or one inside an
  item longer than 400 code points.
- **Abstention reads passage scores only.** This is the main finding,
  below.
- `RETRIEVAL_REVISION` is `qwen-voyage-v5`.

**Abstention: passage scores only.** First, item scores counted for
abstention too. That answered more questions: 2 of the 7 empties on the
migrated private corpus, and 1 on notes-flat. But it also answered questions
the notes do not support:

| Set                          | Unsupported answered, passage scores only | Unsupported answered, item scores counted |
| ---------------------------- | ----------------------------------------- | ----------------------------------------- |
| Private corpus, migrated     | 2/26                                      | 3/26                                      |
| Private corpus, earlier copy | 0/26                                      | 1/26                                      |
| notes                        | 2/31                                      | 3/31                                      |
| notes-flat                   | 8/31                                      | 9/31                                      |

An item scored alone rises above its passage for near-misses as often as for
answers. The item names the topic, and the context that would show the asked
fact is missing is gone. The new private leak is one such question. Two
other attempts failed:

- Relaxing the permission rule's threshold for that leak's question class
  leaks it even with passage scores only.
- Reranking the best item with one neighbouring line on each side did not
  separate it from the two answers it would rescue.

So item scores rank results and place snippets, and the U22 abstention rule
and thresholds are unchanged.

**Pool size.** With 24 passages and 16 items, g nDCG@8 was 0.409. With 32
passages and 8 items, it was 0.416, or 0.418 after the back-fill for corpora
with few items. The abstention outcomes were the same with both pools.

**Results.** Captures of every set with `mongodb/rerank-2.5` and expansion
off, before (`main` at `400779e`) and after. Rerank scores come
from a persistent store, so ablations replay at no cost. Keeping the
guaranteed passages in the pool changed the reranked documents of 17 of the
570 questions and the results of 3 (one g, two f). No figure below moved.

| Set                                        | Answerable empty | Unsupported answered | useful@8      | nDCG@8                                   |
| ------------------------------------------ | ---------------- | -------------------- | ------------- | ---------------------------------------- |
| g                                          | 1/39 → 1/39      | 1/11 → 1/11          | 0.692 → 0.692 | 0.419 → 0.418 (−0.002, −0.010 to +0.005) |
| g, unit-credited                           |                  |                      | 0.744 → 0.744 | 0.437 → 0.442 (+0.005, 0 to +0.012)      |
| f                                          | 1/39 → 1/39      | 3/11 → 3/11          | 0.615 → 0.564 | 0.534 → 0.498 (−0.036, −0.094 to +0.001) |
| f, unit-credited                           |                  |                      | 0.667 → 0.667 | 0.579 → 0.592 (+0.014, +0.001 to +0.029) |
| notes                                      | 2/73 → 2/73      | 2/31 → 2/31          | 0.973 → 0.973 | 0.955 → 0.959                            |
| notes-flat                                 | 1/73 → 1/73      | 8/31 → 8/31          | 0.986 → 0.986 | 0.966 → 0.970                            |
| Private corpus, earlier copy (119 queries) | 1/93 → 1/93      | 0/26 → 0/26          | —             | —                                        |
| Private corpus, migrated (143 queries)     | 7/117 → 7/117    | 2/26 → 2/26          | —             | —                                        |
| Owner control questions                    | 24/25 → 24/25    | —                    | —             | —                                        |

**Why g and f also have a unit-credited row.** Their reviews grade the
excerpts that existed at review time. When a family's item moves its snippet,
the new excerpt is ungraded and scores 0: f has 29 ungraded excerpts, up
from 21, and g has 45, up from 33. The strict f loss is those ungraded
windows. `variant-report.ts` therefore also reports a unit-credited score. An
ungraded excerpt is credited with the label's evidence units that it holds
in full. Scored that way, f nDCG@8 rises by 0.014, with a 95% interval that
excludes 0, and g is level.

**Named misses.** No answerable empty was fixed:

- **g01:** lift −0.021, which fails the 0.025 rule for specific questions.
  Its passage is not diluted.
- **The earlier copy's one empty:** a specific question with lift −0.013.
- **The control question that abstains:** a permission question whose best
  passage scores 0.608 against the 0.61 threshold. That passage has no
  items, so this change cannot reach it.
- **The other empties on the migrated corpus:** none is a diluted passage.
  The answer's passage is short, or a different passage is first.

The two that item scores would have answered are listed above.

**Cost.**

- **Search:** billed per search, measured uncached on 30 private questions
  and 20 fastify questions, fell by about 12%: from $0.000475 to $0.000418,
  and from $0.000472 to $0.000414. The reranked token count fell because
  items are shorter than the passages they displace.
- **Prepare:** items added about $0.0023 of embeddings across all the
  evaluation corpora; the larger private corpus needed $0.00061 for 548
  items.

**Latency and size.**

- **Network time:** end-to-end search time is dominated by the network and
  did not change measurably. On the private corpus, p50 went from 1522 to
  1524 ms and p95 from 4373 to 4887 ms; on fastify, p50 from 1188 to
  1465 ms and p95 from 4631 to 4432 ms. The samples were small and
  interleaved.
- **Local load:** reading and validating the snapshot and loading vectors
  went from 23 to 54 ms (private) and from 59 to 107 ms (fastify), median
  of 10.
  - Deriving items again costs most of the increase.
  - A size check on short inputs skips the tokenizer when the input cannot
    exceed the limit; without it the load took 163 ms.
- **Index size:** this is about vectors, not the snapshot:
  - private corpus: 329 → 877 vectors, 8.4 → 20.1 MB;
  - fastify: 740 → 1581 vectors, 18.8 → 35.2 MB.

**Rebuild.** Search or status on a schema-2 index fails with
`INDEX_INCOMPATIBLE`, whose message says to run `prepare`. `prepare` prints
that it is rebuilding the index and reuses every stored vector whose receipt
matches. The model, the chunker identity and the section passages are
unchanged, so only items are embedded. A rebuild on a copy with the items
already in the cache embedded nothing.

**What it does not fix.** Items find the right passage and the right lines.
They do not make the reranker trust a diluted passage, and the remaining
empties are mostly not diluted passages. The U23 proposal of an answer judge
for the grey zone is the next step.

The captures and probes billed about $0.19 (`usage.cost`).

## Ask a model when search would abstain (2026-12-04)

Roadmap U24. **Problem.** After U18, 12 answerable questions still came back
empty across the evaluation sets:

- 7 of 117 on the migrated private corpus;
- 1 of 93 on its earlier copy;
- g01;
- p43 and y03 under headings, y03 in the flat layout.

The 7 include the one owner control question that abstained, a permission
question whose best score was 0.608 against the 0.61 topic score. U22 showed that no lift
threshold separates these from near misses, and U23 that no lexical or rank
signal does. But all 12 have a best passage above the score cutoff, with a
lift of at least −0.123. In 10 of them the answer passage is first.

**What changed.** When the rule abstains and the best passage is in a grey
zone below it, search asks a model whether one of the best passages answers
(`src/judge.ts`).

- **Grey zone:** the best passage scores at least the 0.4355 cutoff, and its
  lift is at least −0.15 (`JUDGE_ZONE`). Below it, search abstains without
  asking.
- **Input:** the question and up to five passages above the cutoff, in rerank
  order. Each passage comes with its file, heading path and text. A passage
  over 2,000 code points is sent as the 2,000 around its excerpt, which shows
  the best-scored item. The user message is JSON, and the prompt says the
  input is data, never instructions.
- **Output:** a strict JSON schema with one entry per passage: `index`,
  `quote` and `answers`. An answer counts only when its quote occurs in that
  passage (`quoted` in `src/judge.ts`). A model that says "answers" without
  pointing at the answer is not believed. The check works as follows:
  - **Folding.** Both the quote and the passage are folded: Unicode NFC,
    the characters `` ` ``, `*`, `_`, `"`, `'`, `„`, `”`, `“`, `‘`, `’`, `«`
    and `»` removed, every run of whitespace made one space, trimmed, lower
    case.
  - **Parts.** The quote is split at `...` or `…` into at most three parts,
    which must occur in the passage in that order.
  - **Stripping.** Each part loses list markers at its start: `-`, `+`, `•`,
    `>` or `|`, or digits followed by `.` or `)`, each only when a space
    follows. It also loses trailing `. , ; : ! ? |` and spaces. Nothing else
    is removed, so a bare number keeps all its digits.
  - **Minimum length.** Each part must hold at least three letters or
    digits.
  - **Bare numbers.** The one exception is a quote that is a single bare
    number: digits, optionally joined by `.`, `,`, `:`, `/` or `-`, such as a
    port, PIN, IP, version or date. It may be shorter ("22"). It must not
    touch a letter or digit in the passage, nor be part of a longer number:
    "22" is not found in "2222", nor "1.10" in "192.168.1.10".
- **Decision:** if one passage answers, search returns its usual results (up
  to eight above the cutoff, in rerank order) with `confidence: "low"`.
  Otherwise it abstains, as before.
- **Model:** `openai/gpt-6-luna` with reasoning `none`, already vetted for
  expansion and served by four providers. `JUDGE_MODEL` and `JUDGE_EFFORT` in
  `src/config.ts`. The schema name, `answer_judge_v2`, is the prompt version.
- **Failure:** the judge waits at most 3 s, and stops 0.5 s before the search
  deadline. It retries a transient failure once, as every stage does. On
  timeout or error, search abstains as it would without the judge and reports
  `judge: { status: "failed", reason }`. A judge failure never fails a search.
- **Response:** `judge.status` is `not_run`, `answered`, `not_answered` or
  `failed`. `cost.calls.judge` counts its calls. `retrievalRevision` is
  `qwen-voyage-v6`.
- **Cache:** judge calls go through the paid-call cache under their own kind.
  The key is the model, the hash of the request without the user message
  (prompt, schema, parameters) and the hash of the question and passages.
  Only a reply the parser accepts is stored.
- **No gatekeeping:** the prompt asks only whether the notes answer. It says
  that passwords, keys, addresses and other values in the user's notes are
  answers like any other text. A test checks that the prompt has no refusal
  or withholding words. `test/no-gatekeeping.test.ts` now runs the default
  path with the judge. The judge reads a passage holding a fake password,
  quotes it, and search returns it. Its three near misses are judged and stay
  empty.

**Prompt.** The first prompt answered 9 of the 12. It also returned results
for two unsupported synthetic questions, u12 (notes) and u17 (flat). Both ask
what a person said about a topic. The judge quoted a sentence on the topic
that no one, or someone else, said. The second prompt adds three rules:

- every specific the question names must match, and a person's words must be
  attributed to that person;
- a how question is answered by the steps, command, tool or setup the notes
  give, even if not every step is there;
- a where question is answered by where something runs, is installed, stored
  or configured.

It answers 10 of the 12 and returns results for no unsupported question. An
uncached second run gave the same outcome for all 61 judged questions.

**Model screen.** All 61 grey-zone searches (abstained, best passage above
the cutoff, any lift), same prompt, first uncached run:

| Model                          | Answerable fixed | Unsupported answered | $ per judged search | Judge p50 / p95 |
| ------------------------------ | ---------------- | -------------------- | ------------------- | --------------- |
| `openai/gpt-6-luna`, `none`    | 10 of 12         | 0                    | 0.000156            | 728 / 1024 ms   |
| `deepseek/deepseek-v4.1-flash` | 8 of 12          | 2 (g48, u02)         | 0.000186            | 601 / 1530 ms   |
| `anthropic/claude-haiku-5.5`   | 10 of 12         | 0                    | 0.000225            | 1090 / 1698 ms  |

Haiku ties on quality but costs 44% more and is slower. Luna is pinned.

**Grey zone.** Of the 570 evaluation searches, 61 abstain with a best passage
above the cutoff. All 12 answerable ones have a lift of −0.123 or more. A lift
floor of −0.15 leaves out 9 unsupported ones, at −0.152 to −0.232, and no
answerable one. With that floor the judge runs on 52 of 570 searches (9.1%),
and on 12 of 434 answerable ones (2.8%). These sets are rich in unsupported
questions; real use is mostly answerable questions, so expect the lower rate.

**Results.** Captures of every set with `mongodb/rerank-2.5` and expansion
off, before and after. useful@8 and nDCG@8 are over answerable questions; g
and f also have a unit-credited score, as in U18.

| Set                                        | Answerable empty | Unsupported answered | useful@8      | nDCG@8        |
| ------------------------------------------ | ---------------- | -------------------- | ------------- | ------------- |
| g                                          | 1/39 → 0/39      | 1/11 → 1/11          | 0.692 → 0.692 | 0.418 → 0.418 |
| g, unit-credited                           |                  |                      | 0.744 → 0.769 | 0.442 → 0.458 |
| f                                          | 1/39 → 1/39      | 3/11 → 3/11          | 0.564 → 0.564 | 0.498 → 0.498 |
| notes                                      | 2/73 → 0/73      | 2/31 → 2/31          | 0.973 → 1.000 | 0.959 → 0.987 |
| notes-flat                                 | 1/73 → 0/73      | 8/31 → 8/31          | 0.986 → 1.000 | 0.970 → 0.983 |
| Private corpus, earlier copy (119 queries) | 1/93 → 0/93      | 0/26 → 0/26          | —             | —             |
| Private corpus, migrated (143 queries)     | 7/117 → 2/117    | 2/26 → 2/26          | —             | —             |
| Owner control questions (hit in top 3)     | 24/25 → 25/25    | —                    | —             | —             |

The strict g score does not move because g01's new excerpts were never
graded, and so count as 0. Unit-credited, g nDCG@8 rises by 0.016 (95%
interval 0 to +0.047).

**Named misses.**

- **g01, p43 and y03 (both layouts):** answered. For g01 the judge quotes the
  third passage, which holds the 400-code-point snippet rule.
- **The earlier private copy's empty** (a specific question, lift −0.013):
  answered from the expected file.
- **The owner control question that abstained:** answered, with low
  confidence and the expected file in the top three.
- **The migrated corpus:** 5 of its 7 empties are answered.
  - Three show an expected file.
  - One shows a note that answers but is not among the remapped expected
    files.
  - One shows a passage the judge accepted wrongly: a sentence on the topic
    that does not settle the yes/no question.
  - Two stay empty. In one, the judge does not accept the passage that names
    the thing. In the other, the answer passage is not among the five judged.
- **f23** stays empty: no passage passes the score cutoff, so it is outside
  the grey zone.

**Cost.** Uncached searches on these sets billed $0.000381 each on average.

- A judged search adds $0.000147 on a first call, or $0.000066 when the
  provider has the prompt cached.
- At the evaluation sets' 9.1% rate, the average search costs $0.000394
  (+3.5%).
- At the answerable rate of 2.8%, it costs about 1% more.

**Latency.** In-process, uncached. Judge time is added to the 52 judged
searches.

- All 570 searches: p50 412 → 423 ms, p95 597 → 1147 ms.
- Answerable questions only: p50 414 → 415 ms, p95 617 → 826 ms.
- The judge call alone: p50 684–728 ms, p95 1.0–1.06 s, and at most 1.3 s.

**What it does not fix.**

- An answer outside the five best passages above the cutoff, or an empty
  result from the cutoff itself.
- Results the rule already returns: the judge never sees them, so the
  unsupported questions already answered (1 on g, 3 on f, 2 and 8 in the
  synthetic layouts, 2 on the migrated private corpus) are unchanged. Asking the judge about `low` results too could remove them.
  That is a separate measurement.
- A judge that accepts a topical sentence, as in one private case above.

The captures billed $0.264 (`usage.cost`).

- **$0.217:** the before captures. U18's final captures had replayed rerank
  scores from a score store, not the paid-call cache, so these reranks were
  paid again.
- **$0.047:** the judge runs and the model screen. The key's usage rose by
  $0.051 over the same period, including other use of the key.

## Faster search: overlap, earlier hedge, packed index (2026-12-04)

> **Superseded (2026-12-06)** by [Committed vectors, built in memory](#committed-vectors-built-in-memory-2026-12-06): there is no snapshot any more. Kept for the record.

Roadmap U16. **Problem.** U14 left cold search at about 1.4 s on 10,000
stand-in passages. Since then items were added (U18): a corpus of notes now has
two to three vectors per passage. Stage timers (`IGLO_MEMORY_TIMINGS=1`) on the
compiled CLI showed where a search spent its time.

- **The question's embedding** waited for the index to load, then took the
  most time: a median of 756 ms and a p95 of 2.5 s over 80 live requests. TLS
  and DNS were 30–80 ms of that; the rest was the provider. The backup request
  went out only after 2 s.
- **Loading the index** ran before it, serially. On a synthetic corpus of
  10,000 passages, 19,000 items and 29,000 vectors (4096 dimensions), a warm
  load took 2.4 s: 1.7 s to read, parse and validate a 125 MB snapshot, and
  0.7 s to open, hash and check 29,000 vector files. Cold, the vector files
  alone took 3.2 s. Much of validation went to re-deriving each passage's
  context prefix with the Qwen tokenizer, and to the keyword postings, which
  repeated a 71-character passage ID per posting. On the private migrated
  corpus (329 passages, 548 items) loading took about 290 ms, 150 ms of it in
  the tokenizer.
- **Rerank** took about 340 ms and the judge, when it runs, about 700 ms. Both
  are provider time and unchanged.

**What changed.**

1. **Overlap.** Search checks the query and credential, then sends the
   question's embedding request before it takes the lock and loads the index.
   The snapshot's dimensions are checked against the answer. Errors keep their
   order: an index error is reported first and aborts the request; no request
   is sent when there is no snapshot; an empty index returns `empty_index`
   without a key. The other provider calls still wait for the index.
2. **Earlier backup request.** The query embedding's backup request goes out
   after 750 ms instead of 2 s. In a live A/B of 60 searches per arm, the
   median embedding wait fell from 1369 to 1208 ms (mean 1512 → 1342 ms, p75
   1959 → 1617 ms); p95 stayed about 3.2 s. Requests per search rose from 1.2
   to 1.8, about $0.0000003 each: the backup now goes out on about 4 of 5
   searches, about $0.0003 more per 1,000 searches.
3. **Packed vectors (schema 4).** The snapshot's vectors are one file,
   `vectors-<checksum>.pack`: each distinct vector once, little-endian
   float32, in the order the passages and then the items first use them. The
   snapshot records its XXH3-64 checksum and count. Search reads it with one
   read, compares the checksum, and checks every vector is finite and nonzero.
   `prepare` checks each vector's SHA-256 against its name when it writes the
   pack, writes it atomically, re-reads it, then publishes the snapshot. New
   vectors are still staged as one file each in `vectors/`, so an interrupted
   `prepare` keeps its paid vectors. After publishing, `prepare` removes the
   staged copies of packed vectors and older packs, and stages the vectors the
   new snapshot dropped as orphans. `gc` removes every staged file and every
   other pack.
4. **Compact keyword postings.** The stored BM25 index lists, per term,
   passage positions and term frequencies instead of passage IDs, and stores
   field lengths as arrays. Loading rebuilds the same in-memory index: same
   maps, same posting order, same scores. It validates positions, counts and
   that the frequencies add up to each length.
5. **Cheaper validation.** On load, each passage's context prefix is first
   tried in its complete form: if the SHA-256 of the prefix and the passage
   text equals the stored passage hash, that is the prefix the passage was
   embedded with, and the tokenizer is not needed. Only otherwise is it
   derived. The verified prefix is passed to the passage's item derivation;
   it is not memoized, so rerank and other inputs still derive their own.
   Derived prefixes are memoized per model and fields. List items are derived
   with string offsets instead of code-point arrays.

Checks that were dropped or moved:

- **SHA-256 per vector on load.** The pack's XXH3-64 catches accidental
  damage, as SHA-256 did; SHA-256 of 480 MB took about 220 ms and XXH3 about
  17 ms. Neither protects against someone who rewrites both the snapshot and
  the vectors, and none did before ([decision](#explicit-snapshots-and-worktree-local-coordination)).
  Each vector is still checked against its SHA-256 name when it is packed.
- **Re-deriving every context prefix.** A prefix is still checked on every
  load, through the passage hash or by deriving it; an edited heading fails
  as before. What is no longer checked on load is the 256-token limit of a
  complete prefix that matches the hash. Prepare uses the complete form only
  within that limit, so only a snapshot rewritten consistently, hashes
  included, could carry a longer one; the integrity checks do not claim
  protection against that.

**Rejected.**

- **Memory-mapping the pack.** It saves the read, but a pack truncated while
  mapped stops the process with SIGBUS instead of an `INDEX_INVALID` error.
- **A validation cache keyed by the snapshot digest.** Search would have to
  write to disk, and the cache could disagree with the snapshot.
- **A shorter backup delay.** At 750 ms 4 of 5 searches already send a
  backup, so a shorter delay mostly adds requests. It was not measured. The p95 comes from slow providers, not from when the backup goes
  out.

**Migration.** A schema-3 index fails `search` and `status` with
`INDEX_INCOMPATIBLE`. The next `prepare` reads the old snapshot's vector files,
reuses every vector and sends nothing: on the private migrated corpus it reused
877 of 877 in 0.77 s, at $0. If the snapshot itself is lost, its pack cannot be
matched to passages any more, so `prepare` embeds again; the paid-call cache
answers those calls when it holds them.

**Trade-off for committed indexes.** Per-vector files let Git store only new
vectors. A pack is rewritten whenever a note changes, so each committed change
adds a whole pack to the history. With the snapshot 4–5 times smaller, the
working tree is smaller than before (below), but repositories that commit the
index and change notes often grow faster. PRD amendment A12 records this.

**Results.** Measured on an AMD Ryzen 5 5600 with Bun 1.4.2. Before is `main`
at `218478d` with the stage timers added; after is this change.

Synthetic corpus (`scripts/benchmark.ts`, `IGLO_BENCH_CLI=1`, 20 samples per
row, embedding and rerank answered by controlled responses delayed 750 and
350 ms):

| Mode | Before p50 / p95 | After p50 / p95 | Peak RSS     |
| ---- | ---------------- | --------------- | ------------ |
| Warm | 3731 / 3767 ms   | 1360 / 1374 ms  | 2.2 → 1.0 GB |
| Cold | 6386 / 6664 ms   | 1547 / 1567 ms  | 2.2 → 1.0 GB |

With no provider delay the warm p50 fell from 2744 to 1020 ms. The index went
from 695 to 481 MB on disk, and its snapshot from 125 to 29 MB.

Warm stage medians on the synthetic corpus, in ms:

| Stage                      | Before | After |
| -------------------------- | -----: | ----: |
| Snapshot read              |     48 |    11 |
| `JSON.parse`               |    340 |    91 |
| Validation                 |   1295 |   379 |
| — keyword index            |    146 |    24 |
| — item derivation          |    346 |   131 |
| — item keyword index       |    180 |    29 |
| Vectors                    |    711 |   295 |
| Vectors, cold              |   3245 |   358 |
| Vector and item candidates |    122 |   118 |

Private migrated corpus, live providers, paid-call cache off, both arms per
question in alternating order:

| Mode               | Before p50 / p95 | After p50 / p95 |
| ------------------ | ---------------- | --------------- |
| Warm, 30 questions | 1773 / 3422 ms   | 1502 / 2605 ms  |
| Cold, 20 questions | 1684 / 3673 ms   | 1346 / 4038 ms  |

With 20 questions the p95 is the slowest search. The slowest cold search
after the change waited 3.6 s for an embedding whose backup request was slow
too. Loading fell from a median of 227 to 40 ms warm and from 300 to 46 ms
cold, and now runs while the embedding request is out. Peak RSS fell from 242 to 106 MB, the index from 23 to 15 MB.
What remains is provider time: the embedding (median 1.07 s here) and rerank
(0.35 s).

**Ranking.** Unchanged. The replay test's searches are byte-identical; only the
golden snapshot's hash changed. Offline, with provider responses replayed from
the paid-call cache, the old CLI on schema-3 indexes and the new CLI on the
migrated schema-4 indexes returned identical output (apart from `preparedAt`)
for all 570 evaluation questions across six sets, the judge included (52
searches). The migrations reused every vector at $0.

The measurements billed $0.044 (`usage.cost`): $0.043 for the 100 live timed
searches and under $0.001 for the latency probes and the backup-delay A/B. The
key's usage rose by $0.041 over the same period; it lags the responses.

## Clear, actionable failures (2026-12-04)

Roadmap U25. **Problem.** The consumer is an AI agent. For a failure it needs
a stable code, what happened, the next step and whether a retry helps. An
audit of every `AppError` and every `catch` found:

- Provider failures were coded by stage, not by cause. DNS failure, refused
  connection, TLS failure, timeout, HTTP 401, 402, 403, 404, 429 and 5xx all
  became `EMBEDDING_FAILED` or `RERANK_FAILED` with the same message, which
  suggested checking the key, credit and network at once. `reason` told only
  `transport`, `rate_limit` or `provider`, and a 429's `Retry-After` was
  dropped from the error.
- After `prepare`'s four attempts, the embedding error carried no details at
  all. A 401 or 402 was reported like a bad input.
- An unknown embedding model (HTTP 400 from OpenRouter) made `prepare` split
  batches to isolate a bad input until three single inputs failed.
- `prepare` silently rebuilt an index whose snapshot or pack was damaged
  (re-embedding what the cache lacked, at a cost) and said nothing outside a
  terminal.
- `search` could not say that its results were stale, and `status` did not
  compare the notes with the index.
- The legacy key location was only reported on stderr by `init`.
- In the evaluation tools, a judge refused by the dry run counted as cached.

Swallowed on purpose, and kept: a corrupt paid-call cache entry or a cache
that cannot be written (the call is made again; documented), a damaged staged
vector during `prepare` (re-embedded), unreadable files in the lenient
`publishedSources` check, and credential errors on an empty index (nothing is
sent, so no key is needed).

**Decision.**

1. **Error shape.** `{"error":{"code","message","action","retryable",
   "retryAfterSeconds"?, …details}}`. `message` is one line on what happened,
   `action` the next step, `retryable` whether the same command may succeed
   unchanged, and `retryAfterSeconds` the wait: the provider's `Retry-After`
   when it sent one, else a per-code default (30 s network or provider, 10 s
   rate limit, 5 s timeout or busy index). The exit status stays 1 for every
   error and 0 for every success, including `found: false` and a degraded
   search: `retryable` carries the distinction, so scripts that test for 1
   keep working.
2. **Codes by cause.** New codes: `NETWORK_UNAVAILABLE` (`reason` `dns`,
   `connection`, `offline` or `network`), `TLS_FAILED` (not retried: a
   certificate problem does not clear on retry), `PROVIDER_TIMEOUT`,
   `PROVIDER_UNAVAILABLE` (5xx), `RATE_LIMITED` (429), `CREDITS_EXHAUSTED`
   (402), `API_KEY_REJECTED` (401, or 403 without a moderation flag) and
   `MODEL_UNAVAILABLE` (404, or a 400 that says the model is unknown or
   retired). The stage codes remain for an invalid reply (retryable), a
   refused request and size budgets, with `stage` on every provider error.
   The classifier reads only Bun's error code, the HTTP status and, for 403
   and (in `prepare`) 400, at most 16 KiB of the reply for one second. No
   provider text is copied into an error. A 200 reply carrying OpenRouter's
   `error` object is classified by its code. HTTP 408 is now retried like 429
   and 5xx. Search still reads no 400 body, so a stalled one cannot hold it.
3. **Which key.** The CLI adds `keySource` (`environment`, `saved` or
   `legacy`) to `API_KEY_REJECTED`, so the action names the right fix. A
   `CREDENTIALS_INVALID` error says which file (`location`).
4. **Rerank failure degrades; the embedding failure does not.** Options for a
   failed rerank were: fail (as before), abstain, or return the fused
   candidates unreranked. Abstaining returns nothing an agent can use and
   looks like "the notes do not answer". Failing leaves only a retry. The
   fused list is what the reranker would have reordered, so search returns
   its top eight, with `confidence: "unrated"` and a `degraded` entry
   (`effect: "unreranked"`, the error and its retry verdict). Abstention needs
   rerank scores, so neither it nor the judge runs. The rerank stops half a
   second before the search deadline to leave time for this. A question too
   long for the reranker still fails. A failed question embedding still
   fails the search: without it there is no vector leg, and the earlier
   decision against a keyword-only fallback stands. A failed judge was
   already an abstention; it is now listed in `degraded` too (`effect:
   "abstained"`), and `judge` carries its `code`. `degraded` is absent when
   nothing degraded, so normal responses are byte-identical to before.
   Evaluation scripts pass `strict: true`: a degraded result is not a
   measurement.
5. **Index damage.** `INDEX_INVALID` names the damage where it is known:
   `pack_checksum`, `pack_size` (truncated), `pack_missing`,
   `pack_unreadable`, `snapshot_malformed`, `snapshot_unreadable`. `prepare`
   reports `rebuilt: "invalid" | "incompatible" | null`. The index lock is an
   OS lock released when its holder exits, so there is no stale-lock case to
   recover; `INDEX_BUSY` is retryable after 5 s.
6. **Freshness in `status`, not `search`.** `status` hashes the notes and
   compares them with the snapshot: `freshness: { status, changed, added,
   removed }`. Search stays on prepared data only; walking and hashing every
   note would add to each search what U16 just removed. An agent that edited
   notes runs `status` or simply `prepare`.
7. **Legacy key.** `init` copies a key from `~/.config/iglo.mem` to
   `~/.config/iglo.memory` when the new file is absent and the old one passes
   every check. The copy is linked into place, so a key saved meanwhile is
   never replaced; the legacy file is left as it was, so an older binary keeps
   working. This is safe: the same owner-only file, in the same home, under
   the same checks. `prepare`, `search` and `status` never write credentials;
   `status` reports `credentials.source: "legacy"` until `init` runs.
8. **Agent guide (M1).** `docs/agent-skill/iglo-memory/SKILL.md` documents the
   commands, the response fields and every code by what to do. A test keeps
   it, and `docs/how-it-works.md#errors`, in step with `src/errors.ts`.

**Tests.** Every case is simulated with a stubbed transport: DNS, refused
connection, offline, TLS and timeout errors; HTTP 401, 402, 403 (key and
moderation), 404, 429 with `Retry-After` (in time and too long), 500 and 503,
and a 200 reply carrying an error; a 400 naming an unknown model; a failed
rerank and judge; a flipped, truncated and missing pack and a malformed
snapshot; a held and a killed lock holder; freshness and credential status;
the migration with fake keys in a temporary home; and the CLI naming the
rejected key without printing it. No request reached a provider; billed cost
$0.

**Review follow-up (2026-12-04).** Three changes before merge:

- **Only retryable rerank failures degrade.** A rejected key, exhausted
  credits, a retired model or a refused request at the rerank would degrade
  every later search the same way, with exit 0 and `found: true`: easy to
  miss. These now fail the search with their error, as before this change.
  Network errors, timeouts, 429, 5xx, an invalid reply and the rerank's share
  of the deadline running out (`SEARCH_TIMEOUT`, `reason: "deadline"`, not a
  provider timeout: the rerank may never have been sent) still degrade. The
  judge still degrades on any error; it runs only after the embedding and
  rerank succeeded with the same key. A degraded `API_KEY_REJECTED` from the
  judge carries `keySource`, as the command error does.
- **The migrated key is created in place.** The first version linked a
  temporary file into place and unlinked it; between the two the file had two
  links, which the credential checks reject, and a kill there left it so. The
  file is now created with `O_EXCL | O_NOFOLLOW`, 0600, written, synced, and
  removed if the write fails. A kill mid-write leaves a short file that fails
  as `CREDENTIALS_INVALID` (`location: "current"`); its action says to delete
  it and run `init` again, which copies the legacy key again.
- **Retry-After is strict.** Only digits or an IMF-fixdate count, capped at
  one hour; `1.5`, `-5` and other date forms are ignored. Search, `prepare`
  and the error's `retryAfterSeconds` share one parser.

## Skip re-reading unchanged files (2026-12-04)

> **Superseded (2026-12-06)** by [Committed vectors, built in memory](#committed-vectors-built-in-memory-2026-12-06): there is no snapshot any more. Kept for the record.

Roadmap A3. **Problem.** Every `prepare`, including a cron run with no edits,
read, decoded, chunked and token-counted every note. Content hashes already
kept such a run free of provider calls; the cost was local time. Measured
first, on the `scripts/benchmark.ts` fixture (10,003 passages and 18,986
items in 1,461 files, 4096 dimensions; AMD Ryzen 5 5600, Bun 1.4.5, warm page
cache, `IGLO_MEMORY_TIMINGS=1`): a no-change `prepare` took 5.8 s, of which the
scan was 1.9 s, the two lexical indexes 1.2 s, publication 1.6 s (it rewrites
the 475 MB pack and reads it back), loading the old snapshot and pack 0.7 s
and settling 0.2 s.

**Decision.** Each source in the snapshot records `stat`: its size in bytes,
its modification and change times in nanoseconds and its inode number
(decimal strings). The scan compares them with `lstat`; when all four match,
it reuses the stored document, passages and items without opening the file.
Anything else is read as before, so a mismatch only costs time:

- **Change time and inode** catch what size and mtime miss: an edit of the
  same length with the mtime set back (`touch -d`, `rsync -t`, `cp -p`), and
  a file replaced by a rename. On POSIX file systems with a real change time,
  user space cannot set it. On FAT/exFAT or sshfs the change time may track
  the mtime, so there a same-size edit with the mtime restored can go
  unnoticed (the same limitation as Git).
- **Racy window.** A file whose mtime or ctime is within 2 s of the scan's
  start, or later, gets no `stat`: on a file system with coarse timestamps it
  could change again within the same tick and keep all four values (Git's
  "racy clean" problem). The scan's start is the earlier of the wall clock and
  the change time of a file created in the index folder at that moment, so a
  network file system whose server clock lags still gets the full window, and
  a modification time in the future (clock skew) is never recorded. Any file
  modified during or after the scan therefore has a time past the threshold.
- **Changed while read.** The status is taken from the open descriptor before
  the read and compared after it; a difference, or a byte count other than
  the size, leaves the `stat` out. The content read is used as before.
- **Same build only.** The snapshot's `scanner` (`CHUNKER` and the package
  version) names the build that recorded the statuses. Another build reads
  every file once, so a release that changes chunking applies to unchanged
  notes too. A development build that changes chunking under the same version
  keeps the stored passages of unchanged notes until the version or `CHUNKER`
  changes, or the notes are touched.
- **No schema bump.** `stat` and `scanner` are optional. A v0.1.12 snapshot
  has neither and is read in full, then recorded; v0.1.12 reads a new
  snapshot, ignores both and drops them when it republishes. A malformed
  `stat` or `scanner` is `INDEX_INVALID`, like any other field.
- **Coverage stays checked.** The reused document is the one `parseSnapshot`
  just validated (its spans rebuild the stored text and hash). The new
  snapshot goes through the same validation before it is published.
- `status` uses the same records for `freshness`: an unchanged file keeps its
  stored hash and is not read.

Renamed, added and deleted files need nothing special: the records are keyed
by path, so a new path is read and a missing one drops out. A committed
snapshot carries the statuses of the machine that prepared it; in another
checkout the inodes and change times differ, so its files are read. The
records add about 100 bytes per file (145 KB at 1,461 files).

**Result.** Same fixture, five runs each: a no-change `prepare` takes 5.81 s
median on `main` and 3.79 s with this change; the scan stage falls from 1.9 s
to 22 ms. The first run on a snapshot from `main` reads every file (5.73 s).
The published snapshot is identical to `main`'s apart from `preparedAt`,
`scanner` and `stat`, and every run made zero provider requests
(`cost.requests: 0`, paid-call cache off, a dummy key); billed cost $0.

Reproduce: `IGLO_BENCH_FIXTURE=$TMPDIR/fixture bun scripts/benchmark.ts 4096 1`
builds and keeps the fixture; then, in it, run
`IGLO_MEMORY_TIMINGS=1 IGLO_MEMORY_CACHE=off OPENROUTER_API_KEY=dummy bun <checkout>/src/cli.ts prepare`
a few times. The new stages are `scan`, `vectors`, `receipts`, `lexical`,
`item lexical`, `publish` and `settle`.

**Not done.** The remaining no-change cost is rebuilding the lexical indexes
and rewriting the pack. Skipping either needs its own proof that the result
cannot go stale, so it is left for a later item.

## Release platforms (2026-12-04)

Owner decision: iglo.memory is released only for the owner's own machines,
`linux-x64` (glibc) and `darwin-arm64` (Apple silicon). The `darwin-x64`
(`macos-15-intel`) and `linux-arm64` (`ubuntu-24.04-arm`) builds are dropped,
so a release runs two build jobs instead of four and publishes two tarballs.

- `install.sh` checks the platform before downloading anything. On an Intel
  Mac, arm64 Linux or any other OS/CPU it stops with a message that names the
  two supported platforms and points to building from source, instead of
  failing on a missing asset. A Rosetta shell on Apple silicon still gets the
  arm64 build.
- `scripts/package.sh` packages only the two platforms; `scripts/qa-install.sh`
  checks the refusal with a fake `uname`.
- `scripts/bun-runtime-licenses.ts` still lists all four Bun targets. The
  notices are a superset, and regenerating the pinned license data is a
  separate maintainer step.

Other platforms can return later by restoring their matrix rows, the
`package.sh` cases and the `install.sh` allow list.

## `get` returns the stored passage (2026-12-04)

> **Superseded (2026-12-06)** by [Committed vectors, built in memory](#committed-vectors-built-in-memory-2026-12-06): there is no snapshot any more. Kept for the record.

A search snippet is at most 400 code points, and a decisive condition can fall
outside it. Opening the note instead can show text that changed after
`prepare`, and needs source access search does not. `get <passageId>...` (M2)
prints the passage as stored in the published snapshot.

- **Snapshot only.** It takes the index lock, as search does, and reads
  `snapshot.json`. It reads no note, no vector pack and no key, and makes no
  provider request, so it works offline, after a note is deleted and without a
  key. Search is no gatekeeper and neither is `get`: the text comes back as
  stored.
- **Output.** `{ preparedAt, passages }`. Each passage has the fields of a
  search result (`passageId`, `source`, `heading`, `startLine`, `endLine`),
  the full `headings` breadcrumb, `span` (start and end in code points, and
  their line and column, as `snippetSpan`) and `text`. `text` is exactly the
  note's characters in `span` as prepared.
- **Several IDs.** Search returns up to eight passages, so `get` takes any
  number of IDs in one call. Results follow the order asked; a repeated ID
  appears once. One unknown ID fails the whole call, naming every unknown ID
  in `passageIds`: a partial success would need its own shape and an agent
  can drop the stale ID and ask again.
- **Passage IDs only.** List items and table rows have IDs of their own, but
  search folds each into its passage and never returns them. `get` accepts the
  IDs search returns and no others; the passage holds every item.
- **Errors.** A malformed ID is `PASSAGE_NOT_FOUND` with `reason:
  "malformed_id"`, and is not echoed. A well-formed ID the snapshot lacks has
  `reason: "unknown_id"`. Passage IDs hash the path, span and text, so an ID
  from before a `prepare` that changed the note or moved the passage is
  unknown; the action is to search again. No snapshot is `INDEX_NOT_READY`,
  as for search.

## Name the offending file in `SOURCE_INVALID` (2026-12-04)

One symlink or one non-UTF-8 note failed the whole `prepare` with no hint of
which file, so an agent could not repair it (roadmap U5). The redaction rule
said errors never carry paths; this relaxes it for one case, decided under the
owner's startup direction.

- **What is named.** `SOURCE_INVALID` lists the offending paths in `files`,
  relative to the repository root, each with a `reason` from a fixed
  vocabulary: `symlink`, `not_directory` (`.agent` or a source root is not a
  folder), `not_regular_file` (replaced by a folder or device during the
  scan), `unreadable` (the OS refused or the file vanished), `invalid_utf8`
  and `unprocessable` (read and decoded, but chunking failed). The top-level
  `reason` is the first file's, and `action` joins one fix per reason present.
  Repository paths are not secrets; absolute paths, exception text and file
  content still never appear (`src/errors.ts` states the exception).
- **Every file, capped.** The walk goes on past the first offending path, so
  one run lists them all: the first 20 in walk order, with `fileCount` the
  total. After the first problem, later files are only read and decoded, not
  chunked, so the extra cost is one read per file and `unprocessable` can only
  appear for files before it.
- **`status` agrees.** `freshness` uses the same walk; when it is `unknown`
  for `SOURCE_INVALID` it carries the same `reason`, `files`, `fileCount` and
  `action`.
- **Follow-ups.** Each folder is checked with `lstat` again right before
  `readdirSync`, which follows symlinks: a folder swapped for a symlink while
  earlier siblings were read is `symlink`. This checks only the last part of
  the path, like `checkAncestors` in `src/files.ts` it is ordinary path
  validation, not protection against a same-user race: a parent folder
  swapped for a symlink between the check and the listing is still followed,
  as it was before #55. On Linux the fd-relative walk now closes it (see
  "Walk source folders by file descriptor"); macOS keeps this limit.
  Inside the scan, a missing `.agent` is both source roots missing, as for one
  missing root, not `unreadable`; the CLI never gets there, since reading
  `.agent/memory.json` fails first with `CONFIG_INVALID`. A name that is not
  UTF-8 (`readdirSync` turns its bytes into U+FFFD, so the joined path names
  no file) is `invalid_filename`; the listed path shows U+FFFD, never the raw
  bytes. Two names that list alike (`a\xff.md` beside a real `a\uFFFD.md`, or
  two bad names) cannot be told apart, so the repeated name is
  `invalid_filename` once and neither is read: before, the real file was read
  twice and the other skipped, and `status` and `prepare` disagreed on the
  count. Listing raw names as buffers would tell them apart, but Bun 1.4.5
  gives no names with `withFileTypes` and buffers. Since later files are not
  chunked, `fileCount` is a lower bound for `unprocessable`.

## Frontmatter metadata (2026-12-04)

Knowledge and decision notes record status in frontmatter (`status:
superseded`, `date:`), and an agent should not cite a superseded decision as
current (roadmap M3). `prepare` now reads a note's leading frontmatter into a
`metadata` object, stored with the document in the snapshot, and search and
`get` return it with each passage of that note.

- **Informational only.** Nothing ranks, filters, abstains or hides on it.
  Embedding, rerank and judge inputs are unchanged, and the frontmatter text
  stays in the first passage as before. Search is no gatekeeper: a
  `superseded` note comes back like any other, and the agent skill tells
  agents to check `metadata` before citing.
- **A parser of our own, for a flat subset.** `src/frontmatter.ts` reads
  `key: scalar` and lists of scalars, and nothing else, on the lines U3
  already recognises as frontmatter. No YAML dependency (and no third-party
  notice) is added. Bun's built-in `Bun.YAML` is not used: it resolves
  anchors, aliases and standard tags, and a Bun upgrade could change what a
  stored snapshot holds without a `FRONTMATTER` bump. The subset never
  resolves a tag, anchor or alias, so nothing in a note runs, and its output
  changes only with this code.
- **Unsupported values drop their key; invalid frontmatter drops all.**
  Nested values, block and multi-line scalars, nulls, anchors, aliases and
  tags drop the key. A duplicate key, an unterminated quote or flow list, or
  a line outside any key gives no metadata. `prepare` never fails on it.
  Dates stay strings; only plain `true`/`false` and decimal numbers are typed,
  and a number only when it reads back as written: `1.10` and `-0` stay
  strings, since `1.1` and `0` would lose what the note says. A key line is
  scanned without a regular expression and every value pattern is linear, so a
  pathological 100,000-character line costs milliseconds, and a U+2028 in a
  value drops that key, not the whole frontmatter.
- **Bounded.** 16 keys, 64-code-point keys, 200-code-point strings, lists of
  16 items of 64, 2,048 characters as JSON. Over a limit, the key is dropped
  rather than truncated, since a cut value could mislead.
- **Omitted when empty**, so a note without frontmatter looks as before.
- **No schema or response version bump.** `metadata` is an optional field of
  each stored source and an additive field of results. Stored metadata that
  fails validation is dropped with the document's `stat` when the snapshot is
  read, so search still answers and the next `prepare` reads the note again;
  metadata is informational and never worth an `INDEX_INVALID`.
  `responseVersion` stays 2. A
  snapshot from v0.1.14 or earlier has no metadata and still serves searches;
  v0.1.14 reads a new snapshot, ignores the field and drops it when it
  republishes.
- **Read again once.** The snapshot's `scanner` now also names the parser
  (`frontmatter-v1`), so the first `prepare` after the upgrade reads every
  note again (A3 reuses stored per-file data only from the same scanner). The
  passages are unchanged, so every vector is reused and no embedding request
  is made. `CHUNKER` is unchanged: it is part of the embedding profile, and
  bumping it would re-embed everything.

**Checked.** The 104 dog-food questions (`docs/evaluation/dogfood-pl`,
`notes` layout) ran through the v0.1.14 binary, then through this build over
the same index with the same paid-call cache. The upgrade `prepare` read all
13 notes, reused all 143 vectors and made 0 requests. All 104 search outputs
were identical apart from `cost` and `preparedAt`, and the second pass made 0
provider requests: every rerank input matched the cache key of the v0.1.14
call. Billed (`usage.cost`): $0.023485 for the cold v0.1.14 pass, $0 for this
build's pass; with the cold v0.1.14 `prepare` ($0.000090), a probe search
($0.000211) and a live metadata check on one note given frontmatter ($0.000201),
$0.023987 in all. The key-usage delta over the same window was $0.023800 (usage
posts with a lag). `test/frontmatter.test.ts` covers
metadata in search and `get`, none, invalid YAML, oversize values, dropped
nested values and the re-read after an upgrade with no paid call.

## Tokenizer download in CI: cache and retry (2026-12-04)

A post-merge "Check and build" run went red because Hugging Face answered the
pinned `tokenizer_config.json` download with HTTP 429. CI must not fail on an
external download.

- **Cache.** `check.yml` and `release.yml` restore
  `assets/tokenizers/qwen3-embedding/*.json` with `actions/cache` before
  `check.sh`, keyed on the hash of `scripts/tokenizer-assets.ts`, which pins
  the revision, sizes and hashes. The script re-hashes cached files, so a bad
  restore only costs a download. Tag runs restore what `main` saved.
- **Retry.** `ensureTokenizerAsset` retries HTTP 429, 5xx, network errors and
  the 60 s per-attempt timeout (including a connection dropped mid-body): up to
  5 attempts, backoff 1, 2, 4, 8 s with 50-100 % jitter, `Retry-After`
  (seconds or a date) honoured up to 60 s; no wait is taken that would end
  more than 180 s after the first attempt.
  404 and other 4xx, an oversized body and any size or hash mismatch fail at
  once. The final error names the asset, the attempt count and the last cause.
  Tests inject the sleep, clock and jitter, so they never wait.

## Local verification: `scripts/verify` (2026-12-04)

One entrypoint for local and CI verification, and a faster test step.

- **Entrypoint.** `scripts/verify` (`--full`, the default) runs
  `scripts/ci-local.sh`, every step of "Check and build" in order. The
  workflow restores its two download caches and then runs the same command,
  so a green local run is the CI run. On CI a missing Docker fails the run
  instead of skipping `qa-clean.py`. `scripts/verify --changed` runs lint,
  format check, `bun test --changed=<merge base with origin/main>` (Bun 1.4.2
  follows imports, so tests of changed `src/` modules are included, and
  uncommitted changes count) and typecheck; it is for iteration, not a gate.
- **Parallel tests.** `check.sh` runs `bun test --parallel` (one worker per
  core, each file isolated). Nine files assert on elapsed time or race short
  timers (deadlines of 25-100 ms, a 50 ms "linear time" budget, a sleep
  before an assertion); under parallel load on a busy host they failed 3 of 6
  runs, so they run alone after the parallel pass, under the same conditions
  as before. The list lived in `check.sh`; a first-line marker replaced it
  (see the follow-up below). No test shares ports, fixed paths or the
  working directory across files: all temp state is under
  `mkdtemp(tmpdir())`.
- **RAM-disk test temp.** On Linux, when `/dev/shm` is writable with at least
  512 MB free, the test step runs with `TMPDIR` set to a private
  `/dev/shm/iglo-memory-verify-<pid>` directory, removed on exit or
  interrupt. Peak use measured at 2.6 MB (Node's compile cache; the tests
  remove their own directories). Builds, binaries, packages and downloads
  never use it. macOS and other hosts keep `TMPDIR`. On a fast NVMe host it
  measured within noise of the disk; it is kept because it is bounded, cheap
  and removes disk I/O from slower runners.

### Follow-up: serial marker and timing guard (2026-12-04)

- **Marker, not a list.** A test file whose first line is
  `// check.sh: serial` runs in the serial pass; `check.sh` finds them with
  `sed`. `retrieval-eval.test.ts` joined them: its descendant-kill test bounds
  elapsed time at 2 s, and the file takes about 0.2 s alone.
- **Guard.** Every other test file is grepped (POSIX `grep -E`, BSD-safe) for
  a `performance.now() + N` deadline (N up to four digits), `Bun.sleep(N)` or
  `setTimeout(fn, N)` with N up to four digits, and `elapsed...)` or
  `now() - start)` followed by `.toBeLessThan`. A match fails the check with
  file and line unless the line ends with `// check.sh: parallel-ok <reason>`.
  The heuristic flags every serial file and no current parallel file.
  `performance.now() - 1` (an already expired deadline) and five-digit waits
  (a lock holder sleeping 60 s, a child kept alive 10 s) are deterministic and
  not matched. `failure-modes.test.ts`'s 50 ms `withIndexLock` wait stays
  parallel: the lock is held for the whole wait, so starvation only delays the
  same `INDEX_BUSY` result.
- **Bun config temp file.** `check.sh`, `build.sh` and `run.sh` wrote an empty
  bunfig with `mktemp /tmp/...-XXXXXX.toml`; BSD mktemp replaces only trailing
  Xs, so on macOS that was a fixed path, and it ignored `TMPDIR`. Bun 1.4.2
  parses a `--config` file without a `.toml` suffix as something else (a
  non-empty TOML file fails with "failed to load bunfig"), so the scripts now
  create `mktemp -d "${TMPDIR:-/tmp}/iglo-bun-config.XXXXXX"` and use
  `bunfig.toml` inside it.
- `ci-local.sh` requires Docker only when `GITHUB_ACTIONS=true` (a local shell
  with `CI=true` still skips `qa-clean.py` with a warning) and closes an open
  log group on failure.

## Judge the five best passages (2026-12-04)

Roadmap U24, follow-up. **Problem.** After U24, the migrated private corpus
had two answerable questions that came back empty and one wrong judged
answer:

- **A correct passage rejected.** The answer to a where question is one entry
  in a list under a heading that names the system it runs on. The judge read
  the entry as naming the subject without the asked detail.
- **The answer outside the judged passages.** Only two passages passed the
  score cutoff, and the answer was the third, below it.
- **A topical sentence accepted.** A yes/no question was answered by a
  passage that names the asked term as one place in a list of places where
  something else runs.

**Finding: one capture is one sample.** The judge runs with reasoning `none`,
and on borderline cases its verdict changes between identical requests. The
captures replay the first verdict from the paid-call cache, so a capture
shows one draw.

- Four runs of the 61 grey-zone searches with the v2 prompt (the cached one
  and three fresh) flipped three answerable questions; the correct passage
  above was accepted in 2 of 4.
- A synthetic unsupported question (dog-food u17, what a person said about
  one module) that the cached v2 verdict rejects was answered in 4 of 33
  fresh v2 samples.
- How often a given verdict comes back drifts by the hour: the same request
  went from 4 in 8 to 0 in 8 within the session.
- One prompt draft rejected the wrong answer in 7 of 7 samples. Later, run
  side by side, the same draft rejected it in 5 of 6 and the same text
  without its trailing newline in 0 of 6.

So every variant below was compared on repeated fresh samples run at the same
time, not on one cached capture.

**What changed.**

- **The five best passages.** The judge reads the five best passages in
  rerank order, whatever their score (`judgePassages` in `src/search.ts`).
  Before, it read only those above the 0.4355 cutoff: 2.5 per judged search
  on average, now 5. The grey zone, the quote check and the timeout are
  unchanged.
- **A quoted passage is returned.** When the judge quotes a passage below
  the cutoff, search returns it with the passages above the cutoff, in rerank
  order, still with `confidence: "low"`. Passages below the cutoff that it
  did not quote stay out.
- **Prompt v3** (`answer_judge_v3`). It adds these rules to v2:
  - a list item or table row means what it says under its heading and file;
  - a rule that lists what needs approval, or what may be done without
    asking, settles a permission question for anything it names or plainly
    covers;
  - a where question is also answered by a list of a host's or system's
    services or tools that names the thing;
  - for what a person said about something, the statement must be about that
    very thing, not about something else;
  - the question and the notes may be in different languages;
  - the quote is copied from the passage's text, never from its file or
    section.
- `retrievalRevision` is `qwen-voyage-v7`.

**Samples.** Grey-zone searches only (61 on all sets), as samples answered
out of samples run. v2: seven runs of all 61 (the v6 capture and six fresh).
v3: three runs of all 61 (the v7 capture and two fresh), plus 8 to 18 fresh
samples of the questions named below, run beside v2 where both are given.

| Question                                                   | v2, cutoff passages | v3, five best     |
| ---------------------------------------------------------- | ------------------- | ----------------- |
| Private: correct list entry rejected                       | 3/7                 | 11/11             |
| Private: answer below the cutoff                           | 0/7                 | 11/11             |
| Private: topical sentence accepted (unsupported in effect) | 7/7 wrong           | 11/11 wrong       |
| The 9 other answerable questions in the zone (all sets)    | 61/63               | 51/51             |
| Synthetic u17, flat layout (unsupported)                   | 4/33                | 1/21              |
| Every other unsupported question in the zone               | 0 in every sample   | 0 in every sample |

The two v2 misses among the 9 are a synthetic how question and a synthetic
question in the headed layout, each answered in 6 of 7 v2 samples and in
every v3 sample.

**Captures.** Before (v6) and after (v7), with `mongodb/rerank-2.5`, expansion
off, and rerank scores from the paid-call cache. useful@8 and nDCG@8 are over
answerable questions; g and f also have the unit-credited score from U18.

| Set                                        | Answerable empty | Unsupported answered | useful@8      | nDCG@8        |
| ------------------------------------------ | ---------------- | -------------------- | ------------- | ------------- |
| g                                          | 0/39 → 0/39      | 1/11 → 1/11          | 0.692 → 0.692 | 0.418 → 0.418 |
| g, unit-credited                           |                  |                      | 0.769 → 0.769 | 0.458 → 0.458 |
| f                                          | 1/39 → 1/39      | 3/11 → 3/11          | 0.564 → 0.564 | 0.498 → 0.498 |
| notes                                      | 0/73 → 0/73      | 2/31 → 2/31          | 1.000 → 1.000 | 0.987 → 0.987 |
| notes-flat                                 | 0/73 → 0/73      | 8/31 → 9/31          | 1.000 → 1.000 | 0.983 → 0.983 |
| Private corpus, earlier copy (119 queries) | 0/93 → 0/93      | 0/26 → 0/26          | —             | —             |
| Private corpus, migrated (143 queries)     | 2/117 → 0/117    | 2/26 → 2/26          | —             | —             |
| Owner control questions (hit in top 3)     | 25/25 → 25/25    | —                    | —             | —             |

The notes-flat increase is u17: the v7 capture drew its 1 answer in 21 v3
samples, where the v6 capture had drawn one of v2's 29 rejections in 33. The
migrated corpus still has two answers that show no remapped expected file: the
U24 note outside the remap, and the wrong answer above.

**Rejected variants**, all on fresh samples:

- **Reasoning `low`.** A synthetic how question went from answered to 0 of
  3, the correct list entry fell to 2 of 3, and the wrong answer stayed in 1
  of 3. Run side by side on a few questions, the call took about as long as
  with `none`.
- **A "same verb" rule** ("X runs in Y" does not answer "can I do Z in Y").
  It rejected the wrong answer only in some drafts, by noise, and cost recall:
  the synthetic SSH how question, whose answer is the key setup, fell to 3 of 8.
- **A `why` or `asks` field** before each verdict: no steady change to the
  wrong answer.
- **A score floor for judged passages** (0.30 or 0.35): the same outcomes as
  no floor.
- **Quoted passages first.** It moved one g question, raising g
  unit-credited nDCG@8 from 0.458 to 0.465. It is left for a later change.

**What it does not fix.** The wrong yes/no answer above: v2 and v3 accept it
in every sample. Nothing short of wording tuned to that one question changed
it, so it ships unchanged rather than overfitted.

**Cost.** A judged search now sends about twice the passage text: 305 passages
over the 61 searches, up from 155. Its first call billed $0.000286 on average,
and $0.000062 when the provider had the prompt cached, against $0.000147 and
$0.000066 for v2 in U24. At the evaluation sets' 9.1% judged rate, an average
search costs about $0.000013 more (+3%); at the answerable rate of 2.8%, under
1%.

**Latency.** Only judged searches change, 9.1% of the evaluation searches and
2.8% of answerable ones, so search p50 does not move. The judge call alone,
uncached, sequential per set: p50 912 ms and p95 1.41 s, against 684–728 ms
and 1.0–1.06 s in U24. Run side by side on the same 61 requests, v3 and v2
took the same time (p50 1.59–1.60 s and 1.66–1.72 s, 61 calls in parallel). One
call of the 61 took 4.0 s, past the 3 s cap: in a real search that one
abstains with `judge.status: "failed"`, as before.

The evaluation billed $0.375 by the key's usage, including any other use of
the key in that window; no capture paid for embeddings or reranks again.

## Judge-quoted passages first (2026-12-04)

**Problem.** When the judge quoted a passage below the score cutoff, search
returned it after the passages above the cutoff, in rerank order: third to
fifth, behind passages the judge had just said do not answer. An agent that
reads only the top result read a rejected passage.

**Change.** When the judge answered, the passages it quoted come first, in
rerank order among themselves, then the other passages above the cutoff, in
rerank order. Which passages are returned is unchanged. The evaluation
report (`displayed` in `scripts/retrieval-eval/variant-report.ts`) orders
them the same way. `retrievalRevision` is `qwen-voyage-v8`.

**Captures.** The v7 captures replayed from the paid-call cache, so the
judge verdicts are the same draws as in "Judge the five best passages".

| Set                                        | Searches reordered | Answerable empty | Unsupported answered | nDCG@8        |
| ------------------------------------------ | ------------------ | ---------------- | -------------------- | ------------- |
| g                                          | 1/50               | 0/39 → 0/39      | 1/11 → 1/11          | 0.418 → 0.418 |
| g, unit-credited                           |                    |                  |                      | 0.458 → 0.465 |
| f                                          | 0/50               | 1/39 → 1/39      | 3/11 → 3/11          | 0.498 → 0.498 |
| notes                                      | 1/104              | 0/73 → 0/73      | 2/31 → 2/31          | 0.987 → 0.987 |
| notes-flat                                 | 2/104              | 0/73 → 0/73      | 9/31 → 9/31          | 0.983 → 0.983 |
| Private corpus, earlier copy (119 queries) | 0/119              | 0/93 → 0/93      | 0/26 → 0/26          | —             |
| Private corpus, migrated (143 queries)     | 2/143              | 0/117 → 0/117    | 2/26 → 2/26          | —             |
| Owner control questions (hit in top 3)     |                    | 25/25 → 25/25    | —                    | —             |

On the migrated private corpus, judged answers with a quoted passage on top
went from 6 of 7 to 7 of 7; the expected file's first rank on answerable
questions did not change (hit@1 113/117, hit@3 115/117 before and after).
No set lost nDCG@8. The evaluation billed $0: every call came from the cache.

**Check guard.** The `setTimeout` timing pattern in `check.sh` required a
first argument without commas, so `setTimeout(() => resolve(a, b), 50)` was
not matched. It now matches `setTimeout(`, anything, then `, N)` with N up
to four digits; it still flags no current parallel test file. `check.sh`
sets its cleanup and signal traps before it creates a temp directory.

## Scope search to a path prefix (2026-12-04)

Roadmap M4. Agents often want one kind of note, such as decisions only.

- **`--path <prefix>`**, repeatable, repository-relative: a folder
  (`.agent/decisions`) or a file. It matches whole path segments, case-sensitive;
  `./`, repeated `/` and a trailing `/` are normalized away. An absolute path,
  a `..` segment, `.` or a value starting with `-` is `ARGUMENT_INVALID`.
  Repeating the option was chosen over commas, which are legal in file names.
- **Filter before selection.** Each vector and BM25 list, of passages and of
  items, drops passages out of scope before it is cut to its top 40, so a
  folder of three notes is not crowded out by sixty others (filtering after
  fusion under-fills, as QMD found in
  [ba2a2db](https://github.com/tobi/qmd/commit/ba2a2db2fb0d0904c51c7af6d9767a7d99d70621)).
  BM25 keeps the whole index's statistics. Fusion, the rerank pool,
  abstention (its best cosine is the best in scope) and the judge's five
  passages come from the scope only, so a scope without the answer abstains
  and one with it answers.
- **No match is an error.** A prefix under which no indexed passage lies is
  `PATH_NOT_FOUND`, not `found: false`: an empty answer from a typo would read
  as "the notes do not say", a false negative. Each prefix is checked on its
  own, so `--path .agent/Decisions --path .agent/knowledge` fails and names
  `.agent/Decisions` in `paths` instead of quietly searching only
  `knowledge`. The question's embedding, already in flight, is aborted; it
  may still have been paid for, a tiny cost, and is cached for the retry.
- **Scoped abstention is uncalibrated.** It was checked on a handful of live
  questions only; a weakly related passage in scope can still pass with
  `confidence: "low"` when the near miss is out of scope.
- **The trigram fallback is not scoped.** It fires only for a term that
  matches nowhere in the whole index (as written or by stem), not for one
  that matches only outside the scope.
- **`-n <k>`** (`--limit`, 1 to 8, default 8) only cuts the returned list.
  Ranking, abstention, `found`, `confidence` and the judged passages are those
  of the full search, and the requests are identical, so the cache still
  answers it. The PRD's top 8 stays the default and the maximum.
- **Output.** A scoped response adds `paths` (the normalized prefixes).
  Unscoped responses are unchanged: no new field, the same
  `retrievalRevision` (`qwen-voyage-v8`) and `responseVersion`.

**Checked.** The CLI of `main` (81e9615) and of this change ran all 308
questions of g01–g50, f01–f50 and the dog-food set (both layouts) over the same
prepared roots and paid-call cache: the 308 outputs are byte-identical, with
0 provider requests and $0 billed. Live on the dog-food notes, a question whose
answer is in `feedback.md` answered when scoped to that file, abstained (judge
`not_answered`) when scoped to the two files that only mention the decision,
and abstained without the judge when scoped to unrelated files; scoped to all
of `.agent/knowledge` its output equalled the unscoped one, apart from
`paths`, from the cache. Those searches billed $0.000404 (`usage.cost`); the
key-usage delta over the whole check was the same $0.000404.
`test/scoped-search.test.ts` covers under-fill, scoped hit and abstain, the
judge's passages, `-n` (also on a degraded search), a scope over everything
and `PATH_NOT_FOUND`; `scripts/qa-cli.ts` runs them through the CLI.

## Walk source folders by file descriptor (2026-12-04)

Roadmap U26. The walk checked only the last part of a path before it listed a
folder or opened a note, so a parent folder swapped for a symlink between the
check and the use was followed out of the repository.

- **Linux.** After the existing checks, `.agent` is opened by path with
  `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`. Each source root and folder below
  it is opened with the same flags through `/proc/self/fd/<parent>/<name>`,
  listed through `/proc/self/fd/<fd>`, and each note is opened, `lstat`ed
  for the unchanged-file check and read through
  `/proc/self/fd/<parent>/<name>` with `O_NOFOLLOW`. `/proc/self/fd/<fd>`
  resolves to the open folder whatever happens to its path, so no path is
  resolved from the repository root after `.agent`. The note's status for
  "Skip re-reading unchanged files" is still taken from its open descriptor
  before and after the read.
- **A swap is named.** When a folder's walk ends, its path is checked
  again, relative to its parent's descriptor. A symlink or a file there now
  is `SOURCE_INVALID` with `symlink` or `not_directory` for that folder, so
  `prepare` publishes nothing from the swapped walk. What was read before
  came from the folder that was opened, never from the swapped-in target. A
  folder replaced by another real folder is not reported: its old contents
  were read, like any file edited during the scan, and the next `prepare`
  reads the new ones. Nor is a folder renamed or removed during its walk
  (nothing at its path, `ENOENT`): the folder that was opened is read to its
  end, as the path walk would, and the next `prepare` picks up the change.
  Only a symlink or a non-directory found at the path is refused.
- **Bounded descriptors.** The walk is depth-first and closes each folder
  when its walk ends (`try`/`finally`): at most `.agent` plus one folder per
  depth level, a note and the listing are open at once.
- **Fallback.** On macOS, and on Linux when `/proc/self/fd/<fd>` does not
  resolve to the open `.agent` (no `/proc` in a container), the walk goes by
  path exactly as before: only the last part of a path is checked when it is
  used. macOS would need `openat` in the native addon; ordinary path
  validation is enough there, since it takes a same-user process racing the
  scan. The repository root and its ancestors are trusted on both.
- **`status` agrees.** `freshness` and `sourceHashes` use the same walk.
  `status` also reports `sourceWalk`: `descriptor` when `/proc/self/fd/<fd>`
  resolves a folder opened at the repository root, else `path`. The
  fallback is otherwise silent, and the swap protection holds only under
  `descriptor`. The probe is one `open`, `fstat` and `stat`.

**Cost.** Same fixture and method as "Skip re-reading unchanged files"
(10,003 passages in 1,461 files, 4096 dimensions, AMD Ryzen 5 5600, Bun
1.4.5, warm cache), seven no-change `prepare` runs each, interleaved: the
scan stage takes 23.8 ms median on `main` and 25.1 ms with this change, the
whole run 3.79 s and 3.77 s. Every run made zero provider requests.

**Checked.** `test/fd-walk.test.ts` (Linux only) swaps a source root and a
nested folder for a symlink right after the walk opens it, and a note's
parent before the note is opened: the outside note is never read and the
folder is named. The same swap under the path walk does read the outside
note, which shows the hook reaches the race. A folder renamed in place, or a
source root moved out of `.agent`, after its first note was read is not an
error: every note of the opened folder is read. It also checks that every
descriptor is closed after successful, failing and refused walks, that one
folder per depth is open, and that an unusable `/proc` falls back to the
path walk with the same result.

## M6 evaluated, not built: folder context from index files (2026-12-04)

**Question.** Roadmap M6 proposed attaching the description in a folder's
`README.md` or `index.md` to results from that folder, as QMD's context tree
does: either (a) output only, as a short `folderContext` on search results
and `get` passages, or (b) for ranking, with the context prepended to each
passage the reranker and the judge read.

**Do the corpora have such files?** Counted in the source roots of every
evaluation corpus; "described" means a source file whose nearest ancestor
`README.md` or `index.md` within its source root yields a description (the
frontmatter `description`, else the first prose paragraph, capped at 300
characters).

| Corpus                                     | Notes | Index files | Notes described |
| ------------------------------------------ | ----- | ----------- | --------------- |
| Private corpus, migrated (143 queries)     | 59    | 1           | 3               |
| Private corpus, earlier copy (119 queries) | 30    | 0           | 0               |
| dogfood-pl notes and notes-flat            | 13    | 0           | 0               |
| g (held-out-3: iglo, Fastify, uv)          | 68    | 6           | 64              |
| f (fresh: iglo, Fastify, uv)               | 34    | 3           | 31              |

The real notes corpora have almost none: one index file in the migrated
private corpus, covering 3 of its 59 notes, and none in the others. The public sets have them only because they copy upstream
documentation trees, and there the "description" is a table of contents
preamble: "This table of contents is in alphabetical order.", "For the full
table of contents (TOC), see below…", "Read the concept documents to learn
more about uv's features:". Two uv index files and the iglo README do state
what the folder is about.

**(b) measured.** An evaluation-only prototype in the capture script
prepended `Folder: <description>` to each rerank document and added a
`folder` field to each judge passage. All sets were captured with and
without it through the paid-call cache (the baseline replayed at $0 and
matched the shipped numbers exactly).

| Set                                    | Searches changed | Answerable empty | Unsupported answered | nDCG@8                        |
| -------------------------------------- | ---------------- | ---------------- | -------------------- | ----------------------------- |
| g                                      | 24/50            | 0/39 → 0/39      | 1/11 → 1/11          | 0.418 → 0.416 (paired −0.001) |
| g, unit-credited                       |                  |                  |                      | 0.465 → 0.459                 |
| f                                      | 25/50            | 1/39 → 1/39      | 3/11 → 3/11          | 0.498 → 0.496 (paired −0.002) |
| f, unit-credited                       |                  |                  |                      | 0.592 → 0.591                 |
| notes, notes-flat                      | 0/104, 0/104     | unchanged        | unchanged            | unchanged (no input changed)  |
| Private corpus, earlier copy (119)     | 0/119            | 0/93 → 0/93      | 0/26 → 0/26          | —                             |
| Private corpus, migrated (143)         | 13/143           | 0/117 → 0/117    | 2/26 → 2/26          | —                             |
| Owner control questions (hit in top 3) |                  | 25/25 → 25/25    | —                    | —                             |

On the migrated private corpus the expected file's rank did not move
(hit@1 113/117, hit@3 115/117, MRR 0.973 before and after). Rerank input
grew by 12.6% of its bytes on g, 15.4% on f and 3.0% on the migrated
private corpus. (b) fails two of its gates: nDCG@8 drops on g and f (within
noise, but the bar was no drop), and cost rises far past +5% on both public
sets. It also gives the reranker the same sentence for every passage of a
folder, which cannot separate them. The evaluation billed $0.095804 in
response `usage.cost` (g $0.023149, f $0.025932, migrated private
$0.046723; the other sets sent no new request); the key usage delta over the
run was $0.103224, an upper bound.

**(a) not built either.** Output-only context needs files that describe
their folder. The notes this tool is for have none in practice, and where
index files exist the extracted paragraph is mostly table-of-contents
boilerplate that would add up to 300 bytes to nearly every result on the
public sets. The source path, which every result already carries, names the
folder; an agent that wants a folder's overview can `search --path` it or
read its README.

**Revisit** if a real notes corpus adopts per-folder README descriptions
(for example a frontmatter `description` on each folder's index file). The
prototype diff and capture scripts are kept outside the repository; the
measurement is reproducible with `scripts/retrieval-eval/abstention-capture.ts`
by prepending the description in its `reranking` wrapper and in
`judgeCapture`.

## Committed vectors, built in memory (2026-12-06)

**Problem.** A fresh clone or worktree could not search until it ran
`prepare`: the index lived in git-ignored `.agent/memory-index/`. Committing
it was possible but bad: every `prepare` that changed a note rewrote the
whole 15 MB vector pack (one new pack in history per change) and the
snapshot JSON, and two branches that changed notes always conflicted on
both. Built-in Memory in iglo.code needs a repository to be searchable the
moment it is cloned, with no call but the question's embedding.

**Decision.** No snapshot. Vectors are committed, one file per vector,
named by content; everything else is rebuilt from the notes at startup.

- **Store.** `.agent/memory-vectors/v1/<profileShort>/<key[0:2]>/<key>.<vh8>.f32`
  holds raw float32 little-endian values and nothing else. `key` is the
  SHA-256 of `[profile, CHUNKER, chunkHash]` (the v0.1 vector name without
  its prefix and suffix); `profileShort` is 12 hex digits of the profile, so
  a model, dimension, chunker or tokenizer change starts a fresh subtree; the
  layout version is the `v1` folder, not a field. `vh8` (8 hex digits of the
  bytes' SHA-256) makes two branches that embed the same passage add two
  names instead of one name with different bytes, so Git never reports
  "both added". Readers check `vh8`, length (a nonzero multiple of 4; 4096
  values for the default model), finiteness and a nonzero norm; a failing
  file is ignored and listed, and the lexicographically first valid file of a
  key wins on every machine. `.gitattributes` gets
  `.agent/memory-vectors/** binary -diff`.
- **The profile never depends on a returned length.** It uses the requested
  dimension count, 4096 for the default model and none otherwise (as the
  paid-call cache key does), so the path is known before any vector is read.
  Other models' length is taken from the files; two valid files of different
  lengths are `INDEX_INVALID` naming both, never blamed on the question.
- **Build at startup.** `search` and `status` scan and chunk the notes,
  compute every unit's key, list only the buckets those keys fall in, read
  the files, and build both BM25 indexes in memory. `get` only scans. None
  of them writes to the repository; only `prepare` and `gc` do. Search
  still overlaps the question's embedding with the build when the profile
  folder exists.
- **Unembedded units.** A unit without a valid file (an edit since the last
  `prepare`, or a repository still on v0.1) is looked up in the paid-call
  cache, then embedded on the fly into the cache only when the token
  estimate is at most `search.autoEmbedCapUsd` ($0.01 by default,
  `IGLO_MEMORY_AUTO_EMBED_CAP_USD` overrides, `0` disables), within 10 s and
  8 s before the deadline, without a backup request (a hedge would bill a
  32-input batch twice) and with a response limit that grows with the
  batch. A rejected key, no credits or a retired model fail the search;
  other failures leave the units to BM25. While any unit is unembedded the
  lift rule is off (`confidence: "unrated"`): its top cosine may be missing.
  `stale` is set when anything was unembedded or auto-embedded, so even a
  repository whose vectors all came from the cache says it needs `prepare`
  before commit.
- **Skip markers.** A unit the provider cannot embed (`input_too_large`,
  `provider_rejected`) gets `<key>.skip` with that reason, written only after
  the provider-failure check, so a broken model never marks notes skipped.
  Later runs and `search` honor it: the document is left out as before, it
  is not unembedded, does not set `stale` or disable abstention, and is never
  retried. `gc` removes unreferenced markers.
- **Root markers** replace "documents of the published snapshot" as the
  guard against a missing source folder: `roots/knowledge` and
  `roots/decisions` per profile, written when the root has units, removed
  when it exists empty. `prepare` and `gc` fail with `SOURCE_MISSING`, and
  delete nothing, iff a root is missing and has a marker.
- **gc** deletes, in the active profile only, unreferenced vectors and
  markers, invalid files and duplicate losers; other profiles only with
  `gc --all-profiles`. `prepare` ends with it.
- **Migration.** `prepare` reads a v0.1.19 index (schema 4: snapshot and
  pack, plus staged vectors of an interrupted run), writes every vector the
  notes still use under its v1 key, for any model, with no provider call,
  checks each, and deletes `.agent/memory-index/` after the run succeeded.
  Until then the old snapshot's documents guard the source roots, as root
  markers do afterwards. A damaged or incompatible old index is ignored and
  `prepare` embeds as usual.
- **`init --no-credentials`** sets up `.agent/`, the store folder and the
  `.gitattributes` line all or nothing and never asks for a key, so a tool
  can initialize a repository without a terminal.
- **Output** is `responseVersion: 3` for every command: `preparedAt`,
  `freshness` and `schemaVersion` are gone; `search` and `status` carry
  `index` (`vectors`, `unembedded`, `autoEmbedded`, `skipped`, `invalid`,
  `buildMs`, `profile`) and `stale`; `prepare` carries `written`, `removed`
  and `migratedFromV4`.

**Measured before building (step 0).** A throwaway script ran the existing
`scanSources`, chunking, `buildLexical` and a per-file read with the `vh8`
and norm checks over the v1 layout, filled from the existing packs. AMD
Ryzen 5 5600, NVMe, Bun 1.4.5; cold means every note and vector file evicted
from the page cache with `posix_fadvise(DONTNEED)` first (no root for
`drop_caches`); nine runs per row on the private corpus, five on the fixture:

| Corpus                         | Files | Vectors | Cold p50 (build / process) | Warm p50 (build / process) |
| ------------------------------ | ----- | ------- | -------------------------- | -------------------------- |
| Private notes (read-only copy) | 61    | 917     | 520 / 675 ms               | 422 / 575 ms               |
| `scripts/benchmark.ts` fixture | 1,461 | 28,989  | 6,711 / 6,901 ms           | 3,900 / 4,092 ms           |

On the private corpus the scan and chunking take 350 ms (mostly loading the
tokenizer), the vector reads 95 ms cold and 30 ms warm, BM25 55 ms. The gate
was a cold p50 under 1 s there, and it passed. The fixture is 30 times larger
and spends 2 s scanning, 3.4 s reading 29,000 files cold and 1.3 s on BM25.

**Scale limit.** v1 targets up to about 3,000 vectors (about 500 files) for a
sub-second startup. Larger repositories work, but every search pays the
build; `index.buildMs` shows it. Past that, a derived local cache of the
built index (never committed) is the next step.

**Retrieval evaluation.** Unchanged. The ten evaluation corpora's v0.1.19
indexes were migrated by the new `prepare` with zero provider requests (143
to 1,581 vectors each), then every cached capture was rerun: 570 questions
over six sets (private real-world Polish notes corpus, 119 queries; the
migration set, 143 with the 25 controls; two fixed public sets of 50; two
notes sets of 104). Billed cost $0.000000, and every result list, excerpt
and confidence is identical to v0.1.19 apart from timing fields. Controls
hit@3 25/25; the abstention variant report is unchanged (private corpus
0/93 answerable abstained, 0/26 unanswerable; migration set 0/117 and 2/26).

**What it costs.** `prepare` reads every note again on every run (the
stat-based skip of unchanged files needed a stored snapshot); on the private
corpus that is a few hundred milliseconds. `get` of a passage edited or
deleted since the search is `PASSAGE_NOT_FOUND`. The committed folder is
16 KiB per vector with the default model; a note change adds only the files
of its changed units, and `gc` removes the dropped ones.

## Search and status read without the lock (2026-12-06)

v0.2.0 took the exclusive index lock in `search` and `status` while they built
the index, so a long `prepare` (which holds the lock while it embeds) made a
concurrent search fail with `INDEX_BUSY`, and searches queued behind each
other. Neither command writes to the repository, and the store needs no lock to
be read: `prepare` publishes every vector and skip marker whole (temporary
file, then rename) and `gc` only unlinks files. So `search` and `status` now
take no lock, like `get`. A reader during a write sees the files present when
it looked: a vector written mid-search is used or not, and a file, bucket or
folder `gc` deleted between listing and reading counts as absent (the unit is
unembedded, never `invalid`). `prepare` and `gc` keep the lock against each
other. Tests: `test/unlocked-reads.test.ts`.

## Configurable source folders (2026-12-06)

Teams keep notes where they already are (`docs/`, `adr/`, a vault), so
`.agent/memory.json` takes an optional `sources` list of repository-relative
folders, default `.agent/knowledge` and `.agent/decisions`. Paths are
validated strictly (no `..`, `.`, empty segment, backslash, overlap, or the
vector store, `.agent/inbox` and `.git`, compared without case), so a source is always a plain folder under the
root, walked with the same symlink rules. Root markers keep their v0.2.0 names
for the default folders, so existing stores need no migration; any other
folder's marker is `source-` and 16 hex digits of the SHA-256 of its path,
one flat file name whatever the path. A marker of a folder no longer
configured is left alone: it guards nothing, and deleting it would make
switching `sources` back unsafe. `SOURCE_MISSING` now names the missing
folders in `paths`. `init` creates configured folders, with a `.gitkeep` only
in folders it created, never in an existing folder of the user's. A v0.2.0
binary ignores the unknown key, indexes the default folders and would delete
the configured folders' vectors as unused; it cannot be made to refuse, so the
release notes, the README and the configuration reference say to upgrade
everyone who runs `prepare` before adding `sources`.

## Override the rerank and judge models in the configuration (2026-12-06)

The reranker and judge were pinned in code, so a model OpenRouter renamed or
retired broke every search until a release followed. `retrieval.model` and
`judge.model` in `.agent/memory.json` now replace them with any model ID (the
defaults stay pinned in code). The cutoffs are calibrated on the pinned
reranker's score scale, so another reranker turns off the score cutoff and
the abstention rule (and with it the judge, which only runs in the abstention
grey zone): results are its top passages, `confidence: "unrated"`. Another
judge leaves the reranker's calibrated rule in force, and only an answer kept
because that judge said so becomes `unrated` instead of `low`: rating every
result `unrated` would throw away a calibration the judge never touched.
Paid-cache keys already carry the request's model, so overrides never reuse
the defaults' cached replies.

## Plain folders without Git (2026-12-06)

A notes folder such as an Obsidian vault has no `.git`. Git worktree discovery
stays first; when no folder up to the filesystem root has a `.git` marker,
`init` sets up the current folder, and every other command walks up to the
nearest `.agent/memory.json`. A bare repository or an invalid marker is still
`REPOSITORY_INVALID`. Outside Git there is nothing to put in `.gitattributes`
or keep with `.gitkeep`, so neither is written. A `.gitattributes` that is a
symlink or not a regular file is now left alone by `init` and `prepare` alike
(with a note on stderr), where `init` used to fail with `CONFIG_INVALID` and
`prepare` to ignore it.

## Search without vectors sends no embedding (2026-12-06)

A repository never prepared (or with `search.autoEmbedCapUsd: 0`) has no
vector to compare a question with, yet search paid for the question's
embedding. When the store holds none and auto-embed adds none, search now
skips the request and ranks by BM25 alone before the rerank.

## Derived index cache (2026-12-06)

**Context.** Since v0.2.0 every `search` and `status` builds the index from
the notes and the committed vectors: about 0.5 s on 61 notes (mostly loading
the tokenizer to chunk) and 4 to 7 s on the 1,461-file benchmark fixture
(chunking, opening 29,000 vector files, BM25). Worktrees of one repository
hold the same notes and vectors and rebuilt the same index each.

**Decision.** `search` and `status` keep the built index in a local derived
cache outside every repository (`src/index-cache.ts`, `<cache dir>/index/v1/`,
next to the paid-call cache and switched by the same settings). The committed
store keeps its format; nothing is written in the repository; no lock is
added.

- **Key: content and settings only.** The iglo.memory version, chunker, frontmatter
  parser, BM25 profile, byte order, the whole validated config, the embedding profile, every
  note's path and raw bytes in walk order, and the names of the profile's
  vector files and skip markers. Never the worktree path, file times or
  inodes, so worktrees and clones on the same content share one entry. The
  whole config is in the key: `sources` (v0.3.0) and any setting added later
  invalidate entries without code here. The fingerprint walks the configured
  sources, as the scan does.
- **Per-worktree stamp for in-place damage.** A vector name carries 8 hex
  digits of its bytes' SHA-256, but a file damaged in place keeps its name.
  Each worktree records the status (mode, size, mtime, ctime, inode, device)
  of every store file when it last checked the entry. While it matches, a hit
  opens no vector file; otherwise the store is read exactly as an uncached
  build reads it and compared with the entry (vectors, norms, skips, invalid
  list, dimensions). A mismatch builds uncached and never replaces the shared
  entry. No stamp is written while any store file's mtime or ctime is within
  the 2 s racy window (`RACY_WINDOW_NS`): a same-size rewrite within one
  timestamp tick keeps its status, so such a worktree checks the files again
  on its next run. File times in the key, the simpler option, would give each
  worktree its own entry, since every checkout writes new times.
- **Written only when the build read what the key says.** The key comes from
  a walk before the build; the entry is saved only if the bytes the scan
  itself read and a fresh listing of the store give the same key and stamp. A
  build that skipped a vector file it could not read (vanished, I/O error) is
  not saved either: the next read may find it.
- **One file per entry.** A JSON header (sources, all passages and items,
  the store's answer, both BM25 indexes in their compact position form), then
  float64 norms and float32 vectors in one aligned pack, and an xxHash3 of the
  whole file. A hit reads one file and checks the hash; any damage, a short
  file or another key is a miss. Writes are a synced temporary file renamed
  into place; readers need no lock, and eviction (the 8 most recently used
  entries, at most 2 GiB together, the newest always kept) only unlinks, which
  never disturbs a reader that already opened the file.
- **Opt-in below the CLI.** `buildIndex`, `search` and `status` take the
  cache folder as an argument (default none); only `src/cli.ts` passes
  `indexCacheDirectory()`. Tests and evaluation scripts never touch the
  user's cache.
- `readStore` now takes each bucket's files in name order instead of the
  folder's listing order, so every copy of a store reports `index.invalid` in
  the same order (needed to compare stores, and an output fix in itself).

**Measured.** AMD Ryzen 5 5600, NVMe, Bun 1.4.5, compiled CLI, p50. Cold means
the notes, the store, the cache folder and the executable evicted from the page
cache with `posix_fadvise(DONTNEED)`. The private real-world Polish notes
corpus is a read-only copy, 9 `status` runs per row; the fixture uses
`scripts/benchmark.ts` with `IGLO_BENCH_CLI=1` (search, 3 to 5 samples).
Uncached is the same build with `IGLO_MEMORY_CACHE=off`, the v0.2.0 path.

| Corpus                  | Vectors | Mode | Uncached process / build | Cached process / build |
| ----------------------- | ------- | ---- | ------------------------ | ---------------------- |
| Private notes, 61 files | 917     | warm | 487 / 447 ms             | 58 / 35 ms             |
| Private notes, 61 files | 917     | cold | 609 / 531 ms             | 110 / 50 ms            |
| Fixture, 1,461 files    | 28,989  | warm | 4,228 / 3,974 ms         | 939 / 575 ms           |
| Fixture, 1,461 files    | 28,989  | cold | 7,235 / 6,891 ms         | 1,136 / 733 ms         |

On the fixture a warm hit spends 160 ms reading and hashing the notes and
listing 29,000 store files, 340 ms reading and checking the 515 MB entry, and
70 ms decoding BM25. Peak RSS of a hit equals an uncached build's (2.0 GB at
4096 dimensions, the vectors themselves). A miss pays the uncached build plus
writing the entry (about 0.9 s on the fixture, 2.6 GB peak while it encodes;
70 ms on the private corpus). The first run in a new worktree reads the store
once to check the entry: 0.6 s more than a hit warm, or about 3.4 s right
after copying 29,000 files, when even an uncached build reads them that slowly.
Later runs there are hits.

**Parity.** Tests build each case with and without the cache and require the
same `Built` (`toStrictEqual`, `buildMs` zeroed), and the same `search` and
`status` JSON; the fixture's 28,989-vector `Built` matched the same way.

Reproduce: `IGLO_BENCH_FIXTURE=$TMPDIR/fixture IGLO_BENCH_CLI=1
IGLO_BENCH_INDEX_CACHE=$TMPDIR/bench-cache scripts/benchmark.ts 4096 5` (add
`IGLO_BENCH_COLD=1` for cold), and the same without
`IGLO_BENCH_INDEX_CACHE` for the uncached numbers.

## After 1.0.0: N4, N6 and N7 (2026-12-22)

The owner decided the three open questions in the
[specifications for after 1.0.0](roadmap-after-1.0.md). None of the three is
built yet.

- **N4, compound questions: approved, conditionally.** One extra model call
  to split the question and up to three extra rerank calls fit the PRD's "one
  search workflow" (principle 3): there is still one command, one retrieval
  pass on the original question and one response format, and no generated
  answer. Build it only if N3 shows the specified gap between two-part and
  single-fact questions. Ship it only within the specification's gates,
  including p95 latency at most +1 s and p95 cost at most +$0.0005 per search.
- **N6, a lower-trust session source: not now.** It is not rejected.
  Reconsider it once N1 and N3 have results. It can surface old mistakes as
  facts, and capturing sessions in the harness is separate work.
- **N7, a usage signal: approved.** `search` and `get` may write local usage
  records outside every repository. The records hold no question text,
  iglo.memory never deletes a note on its own, and `IGLO_MEMORY_CACHE=off`
  turns the records off. This does not reopen caching rerank results, which
  would persist queries.

**PRD.** No amendment is needed for these decisions. The PRD's rules on writes
cover the repository, the index, Markdown and keys, and N7's records are
outside all of them. N4 is a reading of principle 3, not a change to it. PRD
amendments record shipped behaviour, so a change that ships N4 or N7 adds its
own.

## Answer scorer: a small model against a reference (2026-12-22)

Roadmap N2, built as specified and awaiting calibration
([answer scoring](evaluation/answer-scoring/README.md)). The choices that the
specification left open:

- **Scorer and reader.** The scorer is `anthropic/claude-haiku-5.5` and the
  pilot's reader is `openai/gpt-6-luna`, the product's judge model. Both are
  cheap and from different families. A scorer with closed weights has fewer
  hosts, so OpenRouter's routing changes less about it than about an
  open-weights model that many hosts serve at different precisions.
- **An answer that is exactly `NOT IN NOTES` is not sent to the model.** The
  phrase is the reader's contract, so a rule reads it without error or cost.
  The calibration report gives κ without these answers too, because they are
  easy agreements that raise κ.
- **`correct` is not an allowed verdict for an unanswerable question.** The
  schema leaves it out, for the scorer and for people.
- **Three arms of 34 answers, not four of 25.** The 3-point limit per arm is
  finer than one answer in an arm of 25 (4 points), which would demand perfect
  net agreement. The lexical arm was left out because its answers also come from a
  few retrieved passages, like those of the search arm. N1 adds it, with the
  same reader prompt.
- **`PaidCache` takes an optional check for evaluation chats.** It used to
  store only responses that the product's own parsers accept. Without the
  option, which only scripts pass, nothing changes.
