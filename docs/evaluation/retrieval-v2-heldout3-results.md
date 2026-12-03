# Retrieval v2 third held-out results

**Decision: `PASS`.** The third frozen evaluation of retrieval v2 ran once under
the amended [third held-out freeze](retrieval-v2-heldout3-freeze.md), with no
rerun. Every frozen gate passed. The proposal improved clearly over the native
baseline, returned nothing for all 11 unsupported questions, and had no failed
search.

An earlier attempt stopped in baseline preparation, before any search. That
led to the freeze amendment, which is described in the freeze. No system
answered a g question in that attempt.

## What ran

| Input                       | Value                                                              |
| --------------------------- | ------------------------------------------------------------------ |
| Commit (pin product)        | `d6fd5b09ad7d3a05b3722dd0691adb2f010d5f54`, on `main` `9e7d46e`    |
| Freeze SHA-256              | `ee1b7ed8e7b4bf20999a72c660d1cf89b46f262f054d700acd041853f1f096a2` |
| Labels SHA-256              | `eb93b15accc720e1562923de14abf73d8cbf23a44994bde6cb4bbf47666e4260` |
| Corpus SHA-256              | `cda19d529b6505b7e35be7091b9749b7a095d31fdd9f3722f7e6f7dce697f323` |
| Product `src/` tree         | `7f1135e62ff07f836488f424eab7291ac2b3019c`                         |
| Run identity                | `4dbb8f4ca08ec79aeebf9240a81b054126e748751fd54f15df465d04ee8084f9` |
| Observation summary SHA-256 | `d5d897e1ebc720513cf29043b05e53eb48897f1226437a940c2c0a0970893095` |
| Baseline executable SHA-256 | `8b99f35adb329d3be44a7029ac865f64dde297c5b186c52246f842a001864023` |

The proposal is the v2 search on `main` `9e7d46e`. That build includes the U8
expansion fix (#20), U15 abstention (#21) and the U14 latency work (#23). It
reports `qwen-luna-voyage-v2`, with score cutoff 0.435546875 and the U15
abstention rule (minimum lift 0.07, confident score 0.85). The baseline is
iglo.mem at `9670f62`.

Before the run, the corpus fit preflight printed `FITS` on the materialized
corpus. Each system then prepared each project once, on the first attempt.
Then each of the 50 questions ran one baseline search and one proposal search:
100 observations, none failed, none interrupted, none skipped.

## Gates

| Check                    | Status | Result                                                                |
| ------------------------ | ------ | --------------------------------------------------------------------- |
| `completion`             | PASS   | 100 of 100 observations; all 548 displayed excerpts reviewed          |
| `baseline.useful8`       | PASS   | +0.359 (95% interval 0.205 to 0.513); needs +0.05 and lower bound ≥ 0 |
| `baseline.ndcg8`         | PASS   | +0.205 (95% interval 0.137 to 0.274); needs +0.05 and lower bound ≥ 0 |
| `identifierUseful8`      | PASS   | 0.778 against baseline 0.222; must not regress                        |
| `unsupported.nonempty`   | PASS   | 0 nonempty, maximum 1; baseline 11 of 11                              |
| `unsupported.misleading` | PASS   | 0 misleading, maximum 0; baseline 1                                   |
| `processLatencyP95`      | PASS   | 7.03 s, maximum 15 s                                                  |
| `requestCostP95`         | PASS   | $0.000932, maximum $0.002                                             |
| `costBoundViolations`    | PASS   | 0 prepare and 0 search violations                                     |
| `failedQueries`          | PASS   | 0 failed proposal searches, maximum 1                                 |

All ten checks pass, so the decision is `PASS`.

## Quality

Answerable questions (39), top eight results:

| Metric                 | Baseline | Proposal | Paired delta | 95% interval   | Wins / ties / losses |
| ---------------------- | -------: | -------: | -----------: | -------------- | -------------------- |
| Useful-result@1        |    0.308 |    0.590 |       +0.282 | 0.154 to 0.436 | 11 / 28 / 0          |
| Useful-result@8        |    0.333 |    0.692 |       +0.359 | 0.205 to 0.513 | 14 / 25 / 0          |
| Unit-novelty nDCG@8    |    0.215 |    0.419 |       +0.205 | 0.137 to 0.274 | 27 / 10 / 2          |
| Any supporting excerpt |    0.564 |    0.897 |       +0.333 | 0.205 to 0.487 | 13 / 26 / 0          |
| Facet recall@8         |    0.551 |    0.859 |       +0.308 | 0.167 to 0.462 | 14 / 23 / 2          |
| Unit recall@8          |    0.256 |    0.424 |       +0.169 | 0.094 to 0.245 | 20 / 17 / 2          |

Intervals are paired question bootstraps (seed 20260905, 2,000 samples). By
slice:

| Slice       | Questions | Useful@8 baseline | Useful@8 proposal | nDCG@8 baseline | nDCG@8 proposal |
| ----------- | --------: | ----------------: | ----------------: | --------------: | --------------: |
| paraphrase  |        12 |             0.417 |             0.667 |           0.200 |           0.364 |
| identifiers |         9 |             0.222 |             0.778 |           0.227 |           0.521 |
| ambiguous   |         6 |             0.333 |             0.667 |           0.154 |           0.392 |
| suffix      |         6 |             0.500 |             0.833 |           0.307 |           0.533 |
| facets      |         6 |             0.167 |             0.500 |           0.193 |           0.289 |

The proposal returned nothing for three answerable questions (g01, g11, g38),
which score zero. The baseline returned nothing for g01 and g25.

## Unsupported questions

The 11 unsupported questions are on-topic near-misses (see the freeze). The
proposal returned no results for any of them; each response reports
`found: false` with reason `no_relevant_passages`. The baseline returned
results for all 11.

Reviewers marked one baseline excerpt misleading, for g46: the Fastify
`bodyLimit` default (1 MiB) shown for a question about API Gateway's payload
limit. Both reviewers agreed. One reviewer also marked a baseline g49 excerpt
misleading (the `clientErrorHandler` 400 response); the other did not. The
adjudicator ruled it not misleading: the excerpt says nothing about logging or
aborted requests. The proposal showed nothing for g49, so the ruling cannot
change the decision.

## Expansion and failures

No proposal search failed. Expansion statuses over the 50 searches:

| Status     | Searches | Meaning                                               |
| ---------- | -------: | ----------------------------------------------------- |
| `complete` |       45 | Every generated variant passed validation             |
| `partial`  |        5 | Some variants were dropped, the others were searched  |
| `skipped`  |        0 | Every variant was dropped; only the question was used |

The five partial expansions (g09, g12, g17, g39, g48) dropped seven variants
in all. Before U8, a single invalid variant failed the whole search, as it did
three times in the fresh run.

Sixteen embedding attempts, in 15 searches, ended without a response
(`TRANSPORT_FAILED`). Each had an identical request in the same search that
answered, which is the search embedding hedge (#18) at work. Every search
completed.

## Latency and cost

| Measure                          | Baseline | Proposal |
| -------------------------------- | -------: | -------: |
| Process time, median             |   0.50 s |   3.47 s |
| Process time, p95 (nearest rank) |   0.72 s |   7.03 s |
| Process time, maximum            |   1.27 s |  10.54 s |

Proposal search cost: median $0.000696, p95 $0.000932, maximum $0.000978,
total $0.0358 for 50 searches. Of that, $0.0356 is billed cost and $0.00029 is
the upper bound charged for the 16 attempts without a known bill.

**Billed cost (corrected 2026-12-03).** The provider billed about **$0.042**
for this run:

- Proposal prepare: $0.00228 (iglo $0.000111, Fastify $0.001638, uv
  $0.000526), from response `usage.cost`.
- Proposal searches: $0.0356, from response `usage.cost`, plus 16 attempts
  without a bill in the response.
- Baseline prepare: $0.00422 (iglo $0.000203, Fastify $0.003012, uv
  $0.001004), and baseline searches: $0.00002 in total. The stock executable
  reports no usage, so these were recovered later. The same executable sent the
  same inputs to the same model through the caching proxy, which reads the
  provider's billed `usage.cost` (S0 in [Paid-call cost](paid-call-cost.md)).
  Embedding bills depend only on the input tokens.

The aborted first attempt was billed at most about **$0.0094**: iglo's
$0.000203, plus at most Fastify's $0.003012 for each of the three failed
attempts. The provider rejected the request that held the oversized input, and
a rejected request is not billed. See the
[freeze amendment](retrieval-v2-heldout3-freeze.md#amendment-after-aborted-setup).

**Cap charges, not bills.** The run charged **$0.3429** against its USD 3.00
cap. The aborted attempt charged $0.594 against its own cap, and the two
together **$0.937**. These figures are spending-cap accounting. They include
billed costs, plus the full frozen reservation for every stock baseline call:
$0.2548 for the baseline prepare and $0.001 for each baseline search. Those
reservations were upper bounds, about 60 times the real bill. They were never
spent.

## Review

The blind packet held 548 distinct displayed excerpts. Two independent agent
reviewers graded every excerpt per project (0, 1 or 2), marked misleading
excerpts, quoted the supporting text and credited label evidence units. They
agreed on the grade of 543 excerpts and on both grade and misleading for 536.
The implementation agent adjudicated the other 12 from the blind packet alone.
The [ledger](retrieval-v2-heldout3-run/adjudication.json) records each decision
and reason, and the hash of every review. Only g49 above touched an
unsupported question.

The rules are the fresh run's, applied to both systems alike:

- Where the reviewers agree, reviewer A's quote, credits and facets are used.
- A credit counts only when the credited label unit overlaps the quoted text in
  the same file. Ten credits named the same fact at another location and were
  not counted.
- A positive excerpt whose credited units do not reach its grade adds a pooled
  unit at its quote. Overlapping pooled quotes merge into one unit. This added
  18 pooled units to the 154 label units.

## Evidence

The [run folder](retrieval-v2-heldout3-run) holds the evidence, byte for byte:

| File                                                               | SHA-256                                                            |
| ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| [observations.json](retrieval-v2-heldout3-run/observations.json)   | `d5d897e1ebc720513cf29043b05e53eb48897f1226437a940c2c0a0970893095` |
| [review-packet.json](retrieval-v2-heldout3-run/review-packet.json) | `9da17b344ecb55cadfba73b75bfaefa0ade719dfd206f3d9662c1deb87d3725d` |
| [review.json](retrieval-v2-heldout3-run/review.json)               | `a603b0a6537b527f9cba80587a4d530974d32c332d4c379ceb3531250d69314d` |
| [adjudication.json](retrieval-v2-heldout3-run/adjudication.json)   | `36e90f2e9e88e400ba4876a6b8b4c58c428741eaa75068f999e77314f8da6c57` |
| [results.json](retrieval-v2-heldout3-run/results.json)             | `3c00d82bfb50403e698429eb2cbfc9ec0e0fbe1a42474d29cd4d94a12a98dc8a` |
| [storage.tsv](retrieval-v2-heldout3-run/storage.tsv)               | `dd7c93441695b0d10b9e16fa548bbfb12e11626b658c140d633baa7f03df63e4` |

`observations.json` is the runner's summary, including its inputs, setup
evidence and every observation. `review.json` is the common review sidecar
that `fresh-run.ts score` read; `results.json` is what it wrote. The six
reviews are in [reviews](retrieval-v2-heldout3-run/reviews).

[storage.tsv](retrieval-v2-heldout3-run/storage.tsv) lists every file in run
storage after scoring, with its size and SHA-256: 4,118 files. It shows one
run identity, one summary, six prepare records (all first attempts) and no
claim files. The aborted attempt's setup records and listing are in
[retrieval-v2-heldout3-aborted](retrieval-v2-heldout3-aborted).

Running `computeFresh` from
[fresh-score.ts](../../scripts/retrieval-eval/fresh-score.ts) on the published
`observations.json` and `review.json`, with the frozen labels and the
materialized corpus, reproduces `results.json` byte for byte. This was checked
when this report was written.

## Scope

This result covers the frozen corpus (iglo, Fastify and uv documentation in
English), the frozen models and the pinned build. It says nothing about QMD.
The other release checks listed under roadmap U1 are outside this evaluation.
