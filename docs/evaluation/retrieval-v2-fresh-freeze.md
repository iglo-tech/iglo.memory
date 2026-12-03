# Retrieval v2 fresh held-out freeze

This document freezes a new held-out evaluation of the shipped retrieval v2
pipeline, for roadmap item U1. The 50 original held-out questions were observed
and are no longer held out. The questions, labels, gates, cost rules and
evaluator below were fixed before any system output on the new questions was
seen. No retrieval system has been run on them.

| File                                                             | SHA-256                                                            |
| ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| [retrieval-v2-fresh-freeze.json](retrieval-v2-fresh-freeze.json) | `921028e37347b574d31a67fb6ae77539054d083f816a2dd80d58fc7f380c4594` |
| [retrieval-v2-fresh-labels.json](retrieval-v2-fresh-labels.json) | `70254421506edadfc34f6da1c3950dd35ff66609097783b55ac4e0a490cfbf50` |
| [corpus.json](corpus.json)                                       | `8883c190c1b97d9f44552d7b75419189b7cf2b14a539274f99fc183ef954fc74` |

The freeze JSON binds the labels and corpus by content hash. A run checks these
bytes, so a rebase does not change what was frozen.

## Questions and labels

| Slice       | Questions | Meaning                                                      |
| ----------- | --------: | ------------------------------------------------------------ |
| paraphrase  |        12 | Natural wording that avoids the documents' own terms         |
| identifiers |         9 | Names an exact flag, option, error code, hook or variable    |
| ambiguous   |         6 | Short, underspecified; the label fixes the intended reading  |
| suffix      |         6 | The answer depends on a condition at the end of the question |
| facets      |         6 | Two-part question; each part needs its own evidence          |
| unsupported |        11 | On-topic near-miss whose answer is not in the corpus         |

The 50 questions keep the original held-out mix: 39 answerable and 11
unsupported. They cover iglo (13), uv (17) and Fastify (20) over the same frozen
34-document [corpus](corpus.json); the original held-out set had 10, 17 and 23.
IDs are `f01`–`f50` and every intent family starts with `fresh-`.

The unsupported questions are deliberately on-topic documentation near-misses.
Ten of them (f40–f49) ask for a limit, date, price, version or procedure that
the project documents come close to but never state. Only f50 asks about a
private deployment value. The original unsupported questions (h40–h50) asked
mostly for private, deployment or measured data, such as a production cron
expression or last month's bill. The fresh slice is therefore harder, and its
result is not comparable to the original diagnostic's two nonempty results out
of 11. The gate is unchanged.

- **Drafting.** Three agents, one per project, wrote the questions from the
  corpus files only. They ran no retrieval system. Each evidence item was a
  verbatim quote, checked to occur exactly once in its file, then converted to
  code-point spans.
- **Review.** Two independent agent reviews checked every question: the stated
  answer, answerability, slice fit, overlap with the 80 original questions,
  missing evidence and grades. Neither found a question that repeats an
  original question's fact.
- **Adjudication.** The Phase 1 implementation agent, which wrote this freeze,
  adjudicated both reviews. 23 questions changed. Five were reworded: f26 was not
  ambiguous; f41 and f48 were arguably answered by a stated condition or policy;
  f09 and f45 were unclear. The rest added partial evidence, fixed split or
  truncated quotes, corrected grades, or corrected a stated answer (f08). f50 was kept unchanged, with the
  reason recorded. [The adjudication ledger](retrieval-v2-fresh-adjudication.json)
  (SHA-256 `c05b95e73ac2615451d10fec313a5590bcf1d30a515bb75fe96a9c51b682a882`)
  holds both reviews, their hashes and every decision.

The labels hold 126 evidence units: 67 direct (grade 2) and 59 partial (grade
1), with no overlapping units. They are the initial unit pool for unit-novelty
nDCG. Unsupported questions have no evidence; topical text never counts as an
answer to them.

## Systems and comparators

- **Proposal:** the shipped v2 search (`qwen-luna-voyage-v2`): Qwen3-Embedding-8B,
  prepared BM25, Luna-low expansion, Voyage rerank-2.5 through OpenRouter, score
  cutoff 0.435546875. The measured build is pinned in the freeze (see
  [Product pin](#product-pin)). No corpus document starts with YAML
  frontmatter; the only `---` lines are thematic breaks in Fastify's
  `TypeScript.md` and `Decorators.md` (line 546). Each search runs through the evaluation observer
  (`proposal-observation.ts`) in its own process, as in the original freeze.
- **Native baseline:** iglo.mem at `9670f625661e46935ec1523bb70c6dd8b35d48e4`
  (`openai/text-embedding-3-small`), built with Bun 1.4.2. It is required.
- **Stock QMD: dropped.** QMD needs its local GGUF models. None are cached on the
  evaluation host, so it is not practical here. The QMD quality gates and the
  QMD query budget are dropped. The result can claim nothing about QMD.

Each system gets its own copy of the frozen sources and its own index. Each
system prepares each project once. A failed prepare may be retried in the same
index, at most three attempts in all; every attempt is admitted against the
cap, charged and recorded with its outcome and error code. An interrupted
attempt is never retried. Three failures stop the run before any search. For
each question in label order, the runner runs one baseline
search, then one proposal search. There is one observation per system per
question and no rerun.

## Gates

A run passes only if every check passes. Any `FAIL` or `INCONCLUSIVE` check
means `NO_ROLLOUT`. Quantiles use nearest rank over all 50 proposal attempts,
failures included. Intervals are paired question bootstraps with seed 20260905,
2,000 samples and 95% coverage.

| Check                    | Rule                                                                                              | Origin  |
| ------------------------ | ------------------------------------------------------------------------------------------------- | ------- |
| `completion`             | All 100 observations exist and every displayed excerpt in the top eight is reviewed               | New     |
| `baseline.useful8`       | Useful-result@8 improves by at least 0.05 over baseline, paired lower bound at least 0            | Kept    |
| `baseline.ndcg8`         | Unit-novelty nDCG@8 improves by at least 0.05 over baseline, paired lower bound at least 0        | Kept    |
| `identifierUseful8`      | Identifier-slice useful-result@8 does not regress against baseline                                | Kept    |
| `unsupported.nonempty`   | At most one nonempty result on the 11 unsupported questions, and not more than baseline           | Kept    |
| `unsupported.misleading` | Zero misleading results, and not more than baseline                                               | Kept    |
| `processLatencyP95`      | Proposal process p95 at most 15 seconds                                                           | Kept    |
| `requestCostP95`         | Per-search cost p95 at most $0.002, counting each attempt without a known bill at its upper bound | Changed |
| `costBoundViolations`    | No known prepare or search bill exceeds its computed upper bound                                  | New     |
| `failedQueries`          | At most one failed proposal search                                                                | Kept    |

Changes from the [original release gates](retrieval-v2-release-gates.md), and
why:

- **Unknown request costs.** The original gate required zero unknown request
  costs. A transport failure followed by a successful retry is normal product
  behaviour, but it left one bill unknown and failed that gate. This is not a
  quality result. The fresh gate charges every attempt without a known bill at
  a computed upper bound, so the $0.002 cost limit is still certified. The new
  `costBoundViolations` check proves the bound model on the run's own known
  bills.
- **Budget guard.** The original guard skipped 42 questions after one unknown
  cost. The fresh runner never stops because a cost is unknown. It stops only
  when the run would exceed its hard cap (see below).
- **Completion.** Missing observations and unreviewed excerpts were already
  inconclusive; the fresh gate states this as an explicit check. A failed
  baseline search is an observation, not missing work. Its evidence lists the
  failed baseline questions. Such a search scores zero quality. On an
  unsupported question it has no nonempty or misleading value, so both
  `unsupported` checks are inconclusive.
- **QMD.** Both QMD quality checks are dropped with the comparator.

All other thresholds are the original frozen values.

## Spending cap and cost accounting

The whole run has a hard cap of **USD 3.00**, enforced in
[fresh-run.ts](../../scripts/retrieval-eval/fresh-run.ts). Before each paid unit,
the runner checks that the amount already charged plus the unit's worst-case
reservation fits under the cap. If not, it stops and the remaining units count
as not run, which makes the result inconclusive.

Charges are:

- **Proposal searches and prepare:** the `usage.cost` that OpenRouter returns
  in each response, read by the observer. An attempt without a known bill
  (transport failure, error status, unreadable body) is charged its upper
  bound.
- **Baseline prepare and searches:** the pinned executable does not expose
  usage, so each is charged its full reservation.

The upper bound for one attempt uses the request the product actually sent.
Every tokenizer involved emits at least one UTF-8 byte per token, so request
bytes bound input tokens. The bounds are:

- embeddings: request bytes × input price;
- chat: request bytes × input price + `max_tokens` × output price;
- rerank: (request bytes + query bytes × documents) × price, because Voyage
  bills the query once per document.

Frozen prices are the highest listed across all OpenRouter endpoints and price
tiers on 2026-12-03, because the product does not pin a provider. Before any
paid call, the runner reads the public price list and refuses to start if any
price rose above these values.

| Model                           | Input USD per M tokens | Output USD per M tokens |
| ------------------------------- | ---------------------: | ----------------------: |
| `qwen/qwen3-embedding-8b`       |                   0.04 |                       — |
| `openai/text-embedding-3-small` |                   0.02 |                       — |
| `openai/gpt-5.6-luna`           |                   0.80 |                    3.60 |
| `voyageai/rerank-2.5`           |                   0.05 |                       — |

Reservations:

- **Proposal search: $0.40.** The product enforces these limits before sending:
  rerank payload at most 2 MiB with at most 40 documents and a query of at most
  16 KiB; expansion payload at most 64 KiB with `max_tokens` 1024; two attempts
  per request. The rerank bound is at most $0.138 per attempt, expansion at
  most $0.057, embeddings under $0.002. Two attempts each stay under $0.40.
- **Baseline search: $0.001.** One short query embedding, at most four
  attempts.
- **Prepare:** 16 × source bytes × the system's embedding price per attempt:
  four transport attempts times four times the source bytes. The corpus has 485,578 bytes, so the
  baseline reservation is $0.155 and the proposal reservation $0.311.

**Expected cost.** Development smoke searches cost about $0.0007 each, so 50
proposal searches should cost about $0.035. The proposal prepare is charged as
billed. The baseline prepare is charged its full $0.155 reservation and each
baseline search $0.001. About **$0.24** counts against the cap, plus the
proposal prepare bill. This is a cap charge, not a bill: the reservations are
upper bounds. The [results](retrieval-v2-fresh-results.md) give the billed
cost, about $0.039.

## Evaluator changes

- **Observer retention.** `proposalObserver` dropped response bodies over 2 MiB,
  so the cost of a large prepare batch (32 vectors of 4,096 floats) stayed
  unknown. It now takes a retention limit. Search keeps the 2 MiB default,
  which is above every search response limit; prepare uses 256 MiB.
- **Fresh runner** ([fresh-run.ts](../../scripts/retrieval-eval/fresh-run.ts)).
  It accepts only the freeze digest hard-coded in
  [fresh-contract.ts](../../scripts/retrieval-eval/fresh-contract.ts). It
  verifies the frozen bytes, the corpus, the labels and the baseline
  executable. Before any paid call it refuses any change in the working tree,
  tracked or untracked, whatever the git status settings; a product other than
  the pinned build, checked again during the run (see [Product pin](#product-pin)); storage that
  holds another run identity; and prices above the frozen values. It prepares
  under the retry rule above and records each search exactly once through
  exclusive claims. An interrupted unit is never repeated: its claim stays, it
  is charged at its reservation and it counts as missing. The recorded total is
  summed in a fixed order from the stored evidence. Repeated baseline snippets
  are mapped by the reported start line.
- **Fresh scorer** ([fresh-score.ts](../../scripts/retrieval-eval/fresh-score.ts)).
  It applies the gates above with the unchanged common scorer, summaries and
  paired bootstrap.
- **Contract** ([fresh-contract.ts](../../scripts/retrieval-eval/fresh-contract.ts))
  and **cost model** ([fresh-cost.ts](../../scripts/retrieval-eval/fresh-cost.ts)).
  Changing a frozen value fails validation.
- Tests are in [retrieval-fresh.test.ts](../../test/retrieval-fresh.test.ts)
  and [retrieval-fresh-run.test.ts](../../test/retrieval-fresh-run.test.ts),
  which runs the runner end to end with fake systems and no network.
  The original publication modules are unchanged, so the
  [offline replay](retrieval-v2-final/README.md) still verifies.

## Product pin

`systems.proposal.build` in the freeze names the measured product by git
object id: the tree of `src/`, the blobs of `package.json` and `bun.lock`, and
the blobs of the search observer (`proposal-observation.ts`) and the excerpt
mapper (`proposal.ts`). The runner compares them with `HEAD` and refuses to run
on any difference.

The product also loads files git does not track: `dist/lock.node` and the two
Qwen tokenizer files in `assets/tokenizers/qwen3-embedding/`. The run inputs
record their SHA-256, and the output of `bun install --frozen-lockfile
--dry-run`, which must succeed. The contents of `node_modules` are not hashed;
only the pinned `bun.lock` and that dry run bind them.

The runner repeats the product check before every prepare attempt, before every
search and before it writes the summary. It requires the same commit, a clean
tree and the same generated files each time. On any change it writes
`product-changed.json` to storage and stops without a summary; that storage can
never be resumed, packeted or scored.

The pin ids are empty until the search transport fix merges. The only freeze change allowed after
review is one "pin product" commit:

1. Rebase on the `main` commit that contains the transport fix.
2. Run `bun scripts/retrieval-eval/fresh-run.ts pin`. It writes the three ids
   from `HEAD` into the freeze, formats it, and replaces the old freeze digest
   with the new one in `fresh-contract.ts` and in this document.
3. Commit only those three files as "pin product". The pin command refuses to
   run if the freeze differs from the reviewed digest or is already pinned.

## Phase 2 procedure

1. Pin the product as above. The runner refuses any uncommitted or untracked
   change and records the commit it ran.
2. Materialize the corpus (see [corpus instructions](README.md)) into
   evaluation storage outside tracked files.
3. Build the baseline from `9670f62` with Bun 1.4.2 (`git archive`, then
   `scripts/build.sh`).
4. Copy [the config template](retrieval-v2-fresh-run-template.json), fill in
   the paths and hashes, and run once:
   `bun scripts/retrieval-eval/fresh-run.ts run CONFIG.json`. The runner
   refuses storage that holds any other run identity, so a second run with
   other inputs cannot start in the same storage. `packet` and `score` accept
   only storage with exactly one identity and its summary. The full storage
   listing, with sizes and hashes, is published with the result.
5. `bun scripts/retrieval-eval/fresh-run.ts packet CONFIG.json` writes a blind
   review packet: each distinct displayed excerpt per question, without system
   names or ranks, in a seeded shuffled order.
6. Two independent agent reviews grade every excerpt (0, 1, 2), mark misleading
   excerpts, and credit evidence units. Label evidence becomes the initial unit
   pool; reviewed excerpts that support a question at a location no unit covers
   add pooled units, by the same rules for both systems. Disagreements are
   adjudicated explicitly and recorded. Questions, intended readings and
   answerability do not change after the run.
7. `bun scripts/retrieval-eval/fresh-run.ts score CONFIG.json REVIEW.json`
   computes metrics, intervals, gates and the decision.

Failures remain failures. There are no reruns to improve numbers, and models,
prompts, cutoff, metrics and gates do not change after the run.

## Phase 1 smoke checks

Only development questions were used. Total spending was about $0.01.

- Nine observer searches on development questions: seven succeeded at about
  $0.0007 each. Two failed with `EMBEDDING_FAILED` after both 10-second
  query-embedding attempts timed out. Six CLI searches without the observer all
  succeeded; one took 16 seconds. Qwen embedding latency through OpenRouter
  varied from 0.4 to over 10 seconds. This is product behaviour, and the
  failure and latency gates measure it as is.
- One runner smoke run on development questions `d09` and `d27` (iglo only)
  exercised prepare for both systems, both searches, exact excerpt mapping,
  the review packet and resume without repeats. It charged $0.018 against the
  cap, mostly baseline reservations rather than billed cost.
