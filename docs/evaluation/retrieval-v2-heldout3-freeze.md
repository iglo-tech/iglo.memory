# Retrieval v2 third held-out freeze

This document freezes a third held-out evaluation of retrieval v2, for roadmap
item U1. It gates the release after the U8 (expansion literal failures), U15
(abstention on unsupported questions) and U14 (search latency) fixes. The
questions, labels, gates, cost rules and evaluator below were fixed before any
system output on the new questions was seen. No retrieval system has been run
on them, and no paid call has used them.

| File                                                                   | SHA-256                                                            |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [retrieval-v2-heldout3-freeze.json](retrieval-v2-heldout3-freeze.json) | `ee1b7ed8e7b4bf20999a72c660d1cf89b46f262f054d700acd041853f1f096a2` |
| [retrieval-v2-heldout3-labels.json](retrieval-v2-heldout3-labels.json) | `eb93b15accc720e1562923de14abf73d8cbf23a44994bde6cb4bbf47666e4260` |
| [corpus-heldout3.json](corpus-heldout3.json)                           | `cda19d529b6505b7e35be7091b9749b7a095d31fdd9f3722f7e6f7dce697f323` |

The freeze JSON binds the labels and corpus by content hash. A run checks these
bytes, so a rebase does not change what was frozen. These are the hashes after
the [amendment](#amendment-after-aborted-setup).

## Why a third set

The [fresh held-out set](retrieval-v2-fresh-freeze.md) (f01–f50) was run once
and [observed](retrieval-v2-fresh-results.md). The U8 and U15 fixes respond to
its failures. Its questions are therefore development data now, like the 80
earlier questions. A result on f01–f50 cannot gate the release.

## Corpus: extended

The third set uses an extended corpus,
[corpus-heldout3.json](corpus-heldout3.json): 68 documents, 796,146 bytes.

| Project | Documents |   Bytes | Content                                                           |
| ------- | --------: | ------: | ----------------------------------------------------------------- |
| iglo    |         4 |  45,365 | Unchanged                                                         |
| Fastify |        40 | 554,362 | All 21 `docs/Reference` documents plus 19 of the 20 `docs/Guides` |
| uv      |        24 | 196,419 | All 9 `docs/concepts/projects` plus the other 15 `docs/concepts`  |

Why extend:

- The 34 original documents have been mined three times, by 130 questions. The
  four iglo documents alone carry 36 of them. A third set from the same text
  would mostly re-ask facts that earlier sets already used.
- The added documents are two whole directories at the same pinned upstream
  commits (`70b14e92…` for Fastify, `8473ecba…` for uv) and under the same
  license files. No new source, pin or license enters. Fastify is MIT; uv is MIT
  OR Apache-2.0. No added file carries its own license terms. See
  [the license record](../third-party.md).
- Whole directories add distractors without selecting documents for retrieval
  wins, as the original corpus did. The one exception is `Guides/Ecosystem.md`.
  It was dropped because the baseline cannot embed it (see the
  [amendment](#amendment-after-aborted-setup)). No label evidence was in it.
- iglo is not extended. Newer iglo documents describe this evaluation and the
  U8 and U15 changes themselves, so they would leak answers and labels.
- [corpus.json](corpus.json) stays unchanged, because earlier freezes and
  results bind its hash. The new manifest keeps every original entry; a test
  checks this.

The added documents hold no YAML frontmatter. As before, the only `---` lines
in the corpus are thematic breaks in Fastify's `TypeScript.md` and
`Decorators.md`.

## Questions and labels

| Slice       | Questions | Meaning                                                      |
| ----------- | --------: | ------------------------------------------------------------ |
| paraphrase  |        12 | Natural wording that avoids the documents' own terms         |
| identifiers |         9 | Names an exact flag, option, error code, hook or variable    |
| ambiguous   |         6 | Short, underspecified; the label fixes the intended reading  |
| suffix      |         6 | The answer depends on a condition at the end of the question |
| facets      |         6 | Two-part question; each part needs its own evidence          |
| unsupported |        11 | On-topic near-miss whose answer is not in the corpus         |

The 50 questions keep the held-out mix: 39 answerable and 11 unsupported. They
cover iglo (5), uv (22) and Fastify (23). IDs are `g01`–`g50` and every intent
family starts with `heldout3-`. Every answerable uv and Fastify question has
direct evidence in an added document; 129 of the 154 evidence units are in
added documents.

The unsupported questions are on-topic documentation near-misses, like f40–f49.
Each asks for a limit, release, duration, size or measured value that the
documents come close to but never state. None asks about a private deployment.
The gate is unchanged.

- **Drafting.** Three agents, one per project, wrote the questions from the
  corpus files only. They ran no retrieval system. They saw the 130 earlier
  questions and were told not to repeat any of their facts. Each evidence item
  was a verbatim quote, checked to occur exactly once in its file, then
  converted to code-point spans.
- **Review.** Two independent agent reviews checked every question: the stated
  answer, answerability, slice fit, overlap with the 130 earlier questions,
  missing evidence and grades. Neither found a repeat of an earlier question.
- **Adjudication.** The implementation agent, which wrote this freeze,
  adjudicated both reviews. 16 questions changed. g49 and g50 were replaced:
  the corpus answered their false premises, so they were not unsupported. g02
  was reworded to avoid the document's own terms. The rest added missing
  evidence, replaced truncated or split quotes, removed evidence about another
  option or reading, or lowered a grade. g45 was kept with a note on its
  template. [The adjudication ledger](retrieval-v2-heldout3-adjudication.json)
  (SHA-256 `b1cfb00952be0376daaaffbf9466853d01612a9ec37173f089e9d0aca38a0b09`)
  holds both reviews, their hashes and every decision.

The labels hold 154 evidence units: 90 direct (grade 2) and 64 partial (grade
1), with no overlapping units. They are the initial unit pool for unit-novelty
nDCG. Unsupported questions have no evidence; topical text never counts as an
answer to them.

## Systems and comparators

- **Proposal:** the v2 search at the pinned build (see
  [Product pin](#product-pin)). The models are frozen:
  `qwen/qwen3-embedding-8b` embeddings, `openai/gpt-5.6-luna` expansion and
  `voyageai/rerank-2.5` rerank, all through OpenRouter. Before any paid call
  the runner checks that the product's model constants equal these three, and
  refuses to run otherwise. The freeze does not fix the retrieval revision name
  or the score cutoff: U15 may change them. They are whatever the pinned
  `src/search.ts` contains. Each search runs through the evaluation observer
  (`proposal-observation.ts`) in its own process.
- **Native baseline:** iglo.mem at `9670f625661e46935ec1523bb70c6dd8b35d48e4`
  (`openai/text-embedding-3-small`), built with Bun 1.4.2. It is required.
- **Stock QMD: dropped,** for the reason in the fresh freeze.

Preparation and order are as in the fresh freeze: each system prepares each
project once, with at most three attempts; then, for each question in label
order, one baseline search and one proposal search. There is one observation
per system per question and no rerun.

## Gates

The gates, bootstrap, thresholds, cap, prices, reservations and execution rules
are byte for byte the
[fresh freeze](retrieval-v2-fresh-freeze.md#gates) values; a test checks this.
A run passes only if every check passes. Any `FAIL` or `INCONCLUSIVE` check
means `NO_ROLLOUT`.

| Check                    | Rule                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| `completion`             | All 100 observations exist and every displayed excerpt in the top eight is reviewed               |
| `baseline.useful8`       | Useful-result@8 improves by at least 0.05 over baseline, paired lower bound at least 0            |
| `baseline.ndcg8`         | Unit-novelty nDCG@8 improves by at least 0.05 over baseline, paired lower bound at least 0        |
| `identifierUseful8`      | Identifier-slice useful-result@8 does not regress against baseline                                |
| `unsupported.nonempty`   | At most one nonempty result on the 11 unsupported questions, and not more than baseline           |
| `unsupported.misleading` | Zero misleading results, and not more than baseline                                               |
| `processLatencyP95`      | Proposal process p95 at most 15 seconds                                                           |
| `requestCostP95`         | Per-search cost p95 at most $0.002, counting each attempt without a known bill at its upper bound |
| `costBoundViolations`    | No known prepare or search bill exceeds its computed upper bound                                  |
| `failedQueries`          | At most one failed proposal search                                                                |

## Spending

The cap is **USD 3.00**, and the frozen prices and charging rules are those of
the [fresh freeze](retrieval-v2-fresh-freeze.md#spending-cap-and-cost-accounting).

- **Prepare reservations** grow with the corpus: 16 × 796,146 bytes × the
  embedding price per attempt, so $0.255 for the baseline and $0.510 for the
  proposal.
- **Proposal search: $0.40.** This bound rests on the product's request limits
  in the fresh freeze: rerank payload at most 2 MiB with at most 40 documents
  and a query of at most 16 KiB, expansion payload at most 64 KiB with
  `max_tokens` 1024, and two attempts per request. The pin step must confirm
  that the pinned build keeps these limits. If it does not, the run must not
  start; that needs a new reviewed freeze.
- **Baseline search: $0.001.**

**Expected cost.** The baseline prepare is charged its full $0.255 reservation
and its searches $0.050. At the fresh run's search cost, 50 proposal searches
cost about $0.035, and the proposal prepare bill is under $0.01. About
**$0.34** counts against the cap. The aborted setup charged $0.594 before the
amendment; the amended run has its own $3 cap. These are cap charges, not
bills. The provider billed about $0.042 for the run and at most about $0.0094
for the aborted setup ([results](retrieval-v2-heldout3-results.md#latency-and-cost)).

## Evaluator changes

- **Evaluation profiles.** [fresh-contract.ts](../../scripts/retrieval-eval/fresh-contract.ts)
  now holds one profile per evaluation: its freeze, document, digest, ID
  pattern, family prefix and whether the revision and cutoff are fixed. The
  runner picks the profile from the freeze path and accepts only that profile's
  hard-coded digest. The fresh profile is unchanged.
- **Model check.** The runner compares the frozen models with the product's
  constants (`DEFAULT_MODEL`, `EXPANSION_MODEL`, `DEFAULT_RERANK_MODEL`) after
  the product check.
- **Corpus fit** ([corpus-fit.ts](../../scripts/retrieval-eval/corpus-fit.ts)).
  This is an offline preflight with no network and no credentials. It runs the
  baseline checkout's own chunker on each project and counts every input it
  would send with cl100k. Each input must be at most 8,191 tokens, and each
  64-input request at most 300,000. It also runs the product's chunker and
  batcher on each project. It exits nonzero unless both fit.
- The runner, scorer, cost model, dirty check, product recheck, single-identity
  storage and claim rules are otherwise the fresh ones.

## Product pin

The pin ids in `systems.proposal.build` are empty until U8, U15 and U14 merge.
The only freeze change allowed after review is one "pin product" commit:

1. Rebase on the `main` commit that contains the three fixes.
2. Confirm the search request limits listed under [Spending](#spending).
3. Run `bun scripts/retrieval-eval/fresh-run.ts pin retrieval-v2-heldout3`. It
   writes the five ids from `HEAD` into the freeze, formats it, and replaces
   the old freeze digest with the new one in `fresh-contract.ts` and in this
   document.
4. Commit only those three files as "pin product". The pin command refuses to
   run if the freeze differs from the reviewed digest or is already pinned.

The runner then compares the pin with `HEAD` before every prepare attempt,
before every search and before it writes the summary, as in the fresh freeze.

## Phase 2 procedure

1. Pin the product as above.
2. Materialize [corpus-heldout3.json](corpus-heldout3.json) into a new, empty
   corpus root outside tracked files (see [corpus instructions](README.md)).
3. Build the baseline from `9670f62` with Bun 1.4.2. Then run
   `bun scripts/retrieval-eval/corpus-fit.ts CORPUS_ROOT BASELINE_SOURCE`; it
   must print `FITS`.
4. Copy [the config template](retrieval-v2-heldout3-run-template.json). Use
   new, empty run storage; never reuse fresh-run storage. Run once:
   `bun scripts/retrieval-eval/fresh-run.ts run CONFIG.json`.
5. Write the blind packet, review it with two independent agent reviews,
   adjudicate, and score, as in the fresh freeze. The full storage listing,
   with sizes and hashes, is published with the result.

Failures remain failures. There are no reruns to improve numbers. Questions,
intended readings, answerability, models, metrics and gates do not change after
the run. No paid call uses a g question before Phase 2.

## Amendment after aborted setup

The first Phase 2 run stopped during preparation, before any search.

- **What failed.** The run used the freeze pinned to `main` `9e7d46e` (digest
  `2773bdfd…`), a corpus root materialized from the 69-document manifest
  (`4401c22a…`) and new storage. The baseline prepared iglo. It then failed
  Fastify three times with `EMBEDDING_FAILED`, each attempt in about half a
  second. The frozen rule stopped the run after the third failure.
- **Cause.** The baseline chunker keeps a Markdown list as one block. Fastify
  `docs/Guides/Ecosystem.md` lines 164–745 became one input of 10,242 cl100k
  tokens. `text-embedding-3-small` accepts at most 8,191 tokens per input, so
  the provider rejected the request. Every retry fails the same way. No other
  baseline input exceeded 5,395 tokens.
- **No search ran.** The proposal prepared nothing, and no system received a
  g question. The aborted storage holds no run identity, summary or
  observation, so no outcome on the questions was observed.
- **Charge.** The runner charged **$0.594** against that run's cap. These are
  the full frozen baseline reservations: $0.0145 for iglo and $0.193 for each
  of the three Fastify attempts (16 × 603,133 bytes × $0.02 per million
  tokens). The stock baseline reports no usage, so the real bill was unknown at
  the time. It was later bounded at about $0.0094 by measuring the same calls
  ([results](retrieval-v2-heldout3-results.md#latency-and-cost)).
- **Storage.** The aborted storage stays at
  `/var/tmp/agents/u1-fresh/heldout3-run/run` and is never reused. Its setup
  records, log and full listing are published in
  [retrieval-v2-heldout3-aborted](retrieval-v2-heldout3-aborted).

The amendment made four changes and nothing else:

1. `corpus-heldout3.json` drops `docs/Guides/Ecosystem.md`, leaving 68
   documents and 796,146 bytes. No label evidence was in it.
2. g50's intended reading named Ecosystem.md among the unrelated hapi mentions.
   It now names Routes.md and a joi link in Validation-and-Serialization.md.
   The question, answerability and evidence are unchanged.
3. The corpus fit preflight above was added. On the amended corpus it prints
   `FITS`. The largest baseline input is 5,395 tokens (Fastify), and the
   largest baseline request 22,602. The product chunks and batches all three
   projects.
4. The freeze rebinds the corpus and labels hashes, and is pinned again to
   `9e7d46e`.

The amended run uses new, empty storage and a corpus root materialized from the
amended manifest. It has its own $3 cap.
