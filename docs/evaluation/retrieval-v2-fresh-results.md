# Retrieval v2 fresh held-out results

**Decision: `NO_ROLLOUT`.** The fresh frozen evaluation of retrieval v2 ran
once, under the [fresh freeze](retrieval-v2-fresh-freeze.md), with no rerun.
Retrieval quality improved clearly over the native baseline, and every quality
gate passed. Two frozen gates failed: three proposal searches failed (the limit
is one), and the proposal returned results for all ten unsupported questions it
completed (the limit is one). A third check, `unsupported.misleading`, is
inconclusive because one of those failed searches was an unsupported question.

## What ran

| Input                       | Value                                                              |
| --------------------------- | ------------------------------------------------------------------ |
| Commit (pin product)        | `245c7e16cf0987eee67087fa9088cfec4bec4a94`, on `main` `dfaf84c`    |
| Freeze SHA-256              | `921028e37347b574d31a67fb6ae77539054d083f816a2dd80d58fc7f380c4594` |
| Labels SHA-256              | `70254421506edadfc34f6da1c3950dd35ff66609097783b55ac4e0a490cfbf50` |
| Product `src/` tree         | `a20b46be6730aafd4a34b24ab974430a39c1b7a1`                         |
| Run identity                | `73339c8e7fe71b211e5a1fdb9ae84c17e8c8c9549e8377960cfcfceb9f87da1a` |
| Observation summary SHA-256 | `84b7aa2753d966d6f8af8fd488e9356740ba650007483fd42970389204d2381f` |
| Baseline executable SHA-256 | `8b99f35adb329d3be44a7029ac865f64dde297c5b186c52246f842a001864023` |

The proposal is the shipped `qwen-luna-voyage-v2` search, including the
two-second embedding hedge from #18. The baseline is iglo.mem at `9670f62`.
Each system prepared each project once, with no retry. Then each of the 50
questions ran one baseline search and one proposal search: 100 observations,
none interrupted, none skipped.

## Gates

| Check                    | Status           | Result                                                                   |
| ------------------------ | ---------------- | ------------------------------------------------------------------------ |
| `completion`             | PASS             | 100 of 100 observations; all 530 displayed excerpts reviewed             |
| `baseline.useful8`       | PASS             | +0.231 (95% interval 0.077 to 0.385); needs +0.05 and lower bound ≥ 0    |
| `baseline.ndcg8`         | PASS             | +0.283 (95% interval 0.163 to 0.399); needs +0.05 and lower bound ≥ 0    |
| `identifierUseful8`      | PASS             | 0.556 against baseline 0.444; must not regress                           |
| `unsupported.nonempty`   | **FAIL**         | 10 nonempty, maximum 1; baseline 11 of 11                                |
| `unsupported.misleading` | **INCONCLUSIVE** | 0 misleading among 10 known; f47 failed, so 10 of 11 questions are known |
| `processLatencyP95`      | PASS             | 5.77 s, maximum 15 s                                                     |
| `requestCostP95`         | PASS             | $0.000898, maximum $0.002                                                |
| `costBoundViolations`    | PASS             | 0 prepare and 0 search violations                                        |
| `failedQueries`          | **FAIL**         | 3 failed proposal searches, maximum 1                                    |

Any `FAIL` or `INCONCLUSIVE` check means `NO_ROLLOUT`.

## Quality

Answerable questions (39), top eight results:

| Metric                 | Baseline | Proposal | Paired delta | 95% interval   | Wins / ties / losses |
| ---------------------- | -------: | -------: | -----------: | -------------- | -------------------- |
| Useful-result@1        |    0.256 |    0.564 |       +0.308 | 0.128 to 0.487 | 14 / 23 / 2          |
| Useful-result@8        |    0.385 |    0.615 |       +0.231 | 0.077 to 0.385 | 11 / 26 / 2          |
| Unit-novelty nDCG@8    |    0.253 |    0.535 |       +0.283 | 0.163 to 0.399 | 28 / 7 / 4           |
| Any supporting excerpt |    0.564 |    0.872 |       +0.308 | 0.103 to 0.487 | 15 / 21 / 3          |
| Facet recall@8         |    0.538 |    0.846 |       +0.308 | 0.103 to 0.487 | 16 / 20 / 3          |
| Unit recall@8          |    0.209 |    0.505 |       +0.296 | 0.183 to 0.409 | 25 / 12 / 2          |

Intervals are paired question bootstraps (seed 20260905, 2,000 samples). The
proposal's three failures score zero quality. By slice:

| Slice       | Questions | Useful@8 baseline | Useful@8 proposal | nDCG@8 baseline | nDCG@8 proposal |
| ----------- | --------: | ----------------: | ----------------: | --------------: | --------------: |
| paraphrase  |        12 |             0.417 |             0.583 |           0.291 |           0.577 |
| identifiers |         9 |             0.444 |             0.556 |           0.347 |           0.514 |
| ambiguous   |         6 |             0.333 |             0.667 |           0.177 |           0.425 |
| suffix      |         6 |             0.167 |             0.500 |           0.130 |           0.537 |
| facets      |         6 |             0.500 |             0.833 |           0.234 |           0.594 |

Both systems returned nothing for f23 ("What leaves my machine?").

## Unsupported questions

The 11 unsupported questions are deliberate on-topic near-misses (see the
freeze). The baseline returned results for all 11, and the proposal for all 10
it completed. The score cutoff did not produce an empty result for any of them.
The frozen limit is one nonempty result, so the gate fails. This is not
comparable to the original two nonempty out of 11, which used easier private
and operational questions.

Reviewers judged no excerpt misleading after adjudication. One reviewer marked
the `keepAliveTimeout` default (72000 ms) misleading for f50 ("What
keepAliveTimeout have we configured on our production Fastify servers…"); the
other did not. The adjudicator ruled it not misleading: the excerpt labels the
value as a default and says nothing about a deployment. Both systems showed it
first. Had it been ruled misleading, `unsupported.misleading` would fail instead
of being inconclusive; the decision is the same.

## Failures

All three proposal failures are `EXPANSION_FAILED`. In each, the expansion
model answered (HTTP 200, `finish_reason: stop`). One generated variant broke
the product's literal check, which rejects the whole expansion, and the
product then failed the search instead of searching without expansion:

- f16: the HyDE passage added the backticked literal `uv lock --no-sources`,
  which the question does not contain in that form.
- f31: four variants wrote `HTTP/2` where the question says `HTTP2`.
- f47: one keyword variant dropped the literal `HeroDevs`.

Re-running the product's `parseExpansion` on the recorded responses reproduces
each rejection.

| Question | Slice       | Question text                                                                                   |
| -------- | ----------- | ----------------------------------------------------------------------------------------------- |
| f16      | identifiers | What happens when I pass --no-sources to uv lock?                                               |
| f31      | suffix      | Can web browsers talk to a Fastify HTTP2 server when it runs without TLS?                       |
| f47      | unsupported | How much does HeroDevs charge for Never Ending Support on an end-of-life Fastify major version? |

The baseline had no failures. There were no embedding failures: the hedge sent
a second embedding request in 47 of 50 searches, and 15 of those requests were
aborted after the other one answered.

## Latency and cost

| Measure                          | Baseline | Proposal |
| -------------------------------- | -------: | -------: |
| Process time, median             |   0.46 s |   3.32 s |
| Process time, p95 (nearest rank) |   0.57 s |   5.77 s |
| Process time, maximum            |   0.63 s |   7.22 s |

Proposal search cost: median $0.000713, p95 $0.000898, maximum $0.00102, total
$0.0350 for 50 searches. Of that, $0.0347 is billed cost and $0.00025 is the
upper bound charged for 17 attempts without a known bill (aborted hedge
requests, and one embedding still pending when f47 failed).

**Billed cost (corrected 2026-12-03).** Response `usage.cost` shows
**$0.036** billed for the proposal: $0.00138 for prepare (iglo $0.000111,
Fastify $0.001031, uv $0.000238) and $0.0347 for searches. The stock baseline
reports no usage, and its bill was not measured for this corpus. An
**estimate**, scaled by bytes from the baseline bill measured on the held-out-3
corpus ([Paid-call cost](paid-call-cost.md)), is about $0.0026 for its prepare
and under $0.0001 for its searches. That puts the whole run at about $0.039.

**Cap charges, not bills.** The run charged **$0.2417** against the USD 3.00
cap: the billed proposal cost plus the full frozen baseline reservations
($0.1554 for prepare and $0.001 for each search). Those reservations were upper
bounds and were never spent.

## Review

The blind packet held 530 distinct displayed excerpts. Two independent agent
reviewers graded every excerpt per project (0, 1 or 2), marked misleading
excerpts, quoted the supporting text and credited label evidence units. They
agreed on the grade of 526 excerpts and on both grade and misleading for 523.
The Phase 1 implementation agent adjudicated the other seven from the blind
packet alone; the [ledger](retrieval-v2-fresh-run/adjudication.json) records
each decision and reason, and the hash of every review.

Rules applied to both systems alike:

- Where the reviewers agree, reviewer A's quote, credits and facets are used.
- A credit counts only when the credited label unit overlaps the quoted text in
  the same file. Fifteen credits named the same fact at another location and
  were not counted.
- A positive excerpt whose credited units do not reach its grade adds a pooled
  unit at its quote. Overlapping pooled quotes merge into one unit. This added
  18 pooled units to the 126 label units.

## Evidence

The [run folder](retrieval-v2-fresh-run) holds the evidence, byte for byte:

| File                                                            | SHA-256                                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------ |
| [observations.json](retrieval-v2-fresh-run/observations.json)   | `84b7aa2753d966d6f8af8fd488e9356740ba650007483fd42970389204d2381f` |
| [review-packet.json](retrieval-v2-fresh-run/review-packet.json) | `22bf87ea6215a7d852cc44602744160f9a618014ea7a835228e6e5bc98396c29` |
| [review.json](retrieval-v2-fresh-run/review.json)               | `208297b15c1857581b66f77a174d8ad9d6916202c4201b794379f70d18980b96` |
| [adjudication.json](retrieval-v2-fresh-run/adjudication.json)   | `2ad2de6ed60dfd0b5bd41814f30e95fa381a0afcf9dd8eea0acc963c04f0a6ec` |
| [results.json](retrieval-v2-fresh-run/results.json)             | `142e525498d5060629741f9d3b5b35d541a8ddf82497f0891077a5d5f3a43a6b` |
| [storage.tsv](retrieval-v2-fresh-run/storage.tsv)               | `3aab3d73ad65fe7f0d4d1dc8305c6bb2992c0b2d2fcb12c9c9205b16c568d967` |

`observations.json` is the runner's summary, including its inputs, setup
evidence and every observation. `review.json` is the common review sidecar
that `fresh-run.ts score` read; `results.json` is what it wrote. The six
reviews are in [reviews](retrieval-v2-fresh-run/reviews).

[storage.tsv](retrieval-v2-fresh-run/storage.tsv) lists every file in run
storage after scoring, with its size and SHA-256: 2,536 files. It shows one run
identity, one summary, six prepare records (all first attempts) and no claim
files.

Running `computeFresh` from
[fresh-score.ts](../../scripts/retrieval-eval/fresh-score.ts) on the published
`observations.json` and `review.json`, with the frozen labels and the
materialized corpus, reproduces `results.json` byte for byte. This was checked
when this report was written.
