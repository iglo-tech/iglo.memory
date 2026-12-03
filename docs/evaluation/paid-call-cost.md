# Paid-call cost

Measured 2026-12-03 with the paid-call cache ([#26]) and the cached evaluation
harness. Every dollar figure below is a provider bill unless it is labelled an
estimate or a key delta.

## How cost is measured

- **Billed.** Each response's `usage.cost`, summed per call type. For the 196
  proposal calls of S0 that carry a generation ID, the provider's
  `/api/v1/generation` endpoint returned the same `total_cost` for every one.
  The stock baseline reports nothing, so it runs behind a local caching proxy.
  The proxy reads the same `usage.cost` from its responses.
- **Key delta.** Each run reads the key's cumulative usage
  (`GET /api/v1/key`) before and after, and logs both readings. It also stores
  them in `billing/*.json` in the run storage. The key itself is never printed
  or stored. A delta is an upper bound, for two reasons:
  - Usage posts with a lag, so part of one run's bill can land in the next
    run's window. S2's delta is below its bill for this reason.
  - The delta counts every other use of the key. During these runs another
    agent's capture job used the same key. S1′ sent no request at all, yet the
    key rose by $0.0129 while it ran.
- **Attempts with no bill in the response.** These are hedged or aborted query
  embeddings: 23 in S0 and 25 in S2. Each is one query of under 100 tokens,
  which costs under $0.000001.
- **Estimates.** The preflight prints an estimate before anything is spent, and
  it is always labelled as one. It prices each uncached expansion at its full
  `max_tokens` and each rerank at 40 average passages. That is why it says
  about $0.25 for a run that was billed $0.042.

## Scenarios

Runs used one new, empty cache and fresh storage per run. Corpus: held-out-3
(68 documents). Both systems: the stock baseline and the product. Units: 50
questions × 2 systems.

| Scenario | What changed                                  | Billed        | Key delta (upper bound) | Paid calls (embedding inputs, expansions, reranks) |
| -------- | --------------------------------------------- | ------------- | ----------------------- | -------------------------------------------------- |
| S0       | First run, cold cache: g01–g50                | **$0.041986** | $0.082698               | 2,151, 50, 48                                      |
| S1       | Same run again                                | **$0.001199** | $0.007417               | 5, 1, 2                                            |
| S1′      | Same run a third time                         | **$0**        | $0.012888               | 0, 0, 0                                            |
| S2       | 50 new unlabeled questions, same corpus       | **$0.034259** | $0.028082               | 280, 50, 50                                        |
| S3       | One paragraph of one document edited; g01–g50 | **$0.002478** | $0.014682               | 2, 0, 5                                            |
| S4       | Gates versus v0.1.2: replay test and rescore  | **$0**        | n/a                     | none (offline)                                     |
| Total    | All six (billed, provider-verified)           | **$0.079922** | $0.157828               |                                                    |

What each scenario paid for:

- **S0, $0.041986:**
  - baseline prepare $0.004219;
  - proposal prepare $0.002437;
  - baseline searches $0.000020;
  - proposal searches $0.035310: rerank $0.022967, expansion $0.012279 and
    query embeddings $0.000064.
- **S1, $0.001199.** All of it is the two searches that failed in S0 (g16 and
  g17; see [Failures](#failures)). A failed search stores only the calls that
  succeeded, so the rerun paid for the rest. The other 98 units cost nothing
  and produced the same outputs as S0.
- **S1′, $0.** Zero provider requests. All 100 outputs are identical to S1.
  This is the steady state of an unchanged rerun.
- **S2, $0.034259:**
  - expansion $0.009127 and rerank $0.025063;
  - proposal query and variant embeddings $0.000057;
  - baseline query embeddings $0.000012.

  Both prepares came from the cache.

- **S3, $0.002478.** The edited `iglo/.agent/knowledge/README.md` paragraph
  changed one passage per system. The run re-embedded those **2 chunks**: 1
  baseline input for $0.000009 and 1 proposal input for $0.000005. Every other
  vector came from the cache. 5 of the 50 reranks were paid again, for
  $0.002464, because the edited passage was among their candidates and the
  rerank key includes every candidate's text. All 50 expansions were cached.

**Where the money goes.** In a proposal search, rerank is about 65% of the bill
and expansion about 35%. Query embeddings are under 0.2%. Over S0 as a whole,
rerank and expansion are 84%, and the one-time prepares are most of the rest.

**Earlier pass.** A first pass of S0–S2 ran on a separate cache before key
readings were added: S0 $0.040968, S1 $0.001037 and S2 $0.034165, billed per
responses. It is superseded by the table above. With it, this work was billed
$0.156 in total.

## S4: gates against v0.1.2

**Ranking is unchanged.** Live provider responses are not reproducible:
expansion text and float results vary between calls. So ranking identity is
proven offline instead. `test/replay.test.ts` replays a deterministic provider
through the v0.1.2 call shape and through the cached path, cold and warm. Both
must reproduce output recorded on v0.1.2 (`test/fixtures/replay.json`) byte
for byte. They do. The Polish-aware lexical leg later changed the ranking on
purpose, so the fixture's searches were recorded again; its provider calls,
prepare output and snapshot still match v0.1.2.

**Rescore.** `scripts/retrieval-eval/rescore.ts` scored S0 and S1 with the
held-out-3 labels and the adjudicated review sidecar
([review.json](retrieval-v2-heldout3-run/review.json)). Displayed excerpts that
were never graded count as grade 0: not useful and not misleading. The script
first reproduced the v0.1.2 run's own result from its observations, `PASS` with
0 ungraded excerpts.

| Gate                                  | v0.1.2 run ([#22]) | S0 (cold)       | S1 (S0, failed searches rerun) |
| ------------------------------------- | ------------------ | --------------- | ------------------------------ |
| `baseline.useful8` mean Δ (lower 95%) | 0.3590 (0.2051)    | 0.3333 (0.1795) | 0.3590 (0.2051)                |
| `baseline.ndcg8` mean Δ (lower 95%)   | 0.2046 (0.1374)    | 0.1875 (0.1158) | 0.2043 (0.1374)                |
| `identifierUseful8`, proposal         | 0.7778             | 0.6667          | 0.7778                         |
| `unsupported.nonempty` / `misleading` | 0 / 0              | 0 / 0           | 0 / 0                          |
| `failedQueries` (maximum 1)           | 0                  | **2: FAIL**     | 0                              |
| `requestCostP95` (maximum $0.002)     | $0.000932          | $0.000915       | cached, not meaningful         |
| `processLatencyP95` (maximum 15 s)    | 7.03 s             | 7.87 s          | cached, not meaningful         |
| Decision                              | `PASS`             | `NO_ROLLOUT`    | `PASS`                         |

Every quality gate passes on S0 and S1. The cost and latency gates pass on the
uncached S0. S0 fails only `failedQueries`, for the reasons below. S1 and S1′
pass every gate.

Four displayed excerpts were never graded and count as grade 0 (S1; S0 has the
same four):

- proposal g04, rank 5: uv `docs/concepts/resolution.md` 15827–16227;
- proposal g23, rank 2: uv `docs/concepts/tools.md` 8551–8951;
- proposal g37, rank 5: Fastify `docs/Reference/Hooks.md` 6876–7276;
- baseline g50, rank 3: Fastify `docs/Reference/Principles.md` 1609–1732.

### Failures

Four of the 200 uncached proposal searches failed, and every retry of the same
search succeeded. None of the failures is caused by the cache:

- S0 g16: the expansion response was unusable (`EXPANSION_FAILED`).
- S0 g17: a variant embedding stalled for 10 s, then hit the search deadline
  (`EMBEDDING_FAILED`).
- First-pass S0 g12 and g13: the same kind of embedding stall.

A cold request goes upstream byte for byte, and a failed response is never
stored. Median query-embedding latency matched the v0.1.2 run (0.8–0.9 s
against 0.7 s). The [fresh freeze](retrieval-v2-fresh-freeze.md#phase-1-smoke-checks)
records the same 10-second stalls. The v0.1.2 run had none in its 50 searches,
and a cold run with two would fail `failedQueries`. That is a gate-sensitivity
risk from provider latency. It is not a ranking change.

## Running a measurement

`fresh-run.ts run CONFIG.json` with `"mode": "measurement"` is a cost run, not a
release gate. It needs no product pin or clean tree. It may replace `questions`
(a list of `{ id, project, question }`), `corpusManifest` and `capUsd`. Add
these fields to the frozen config:

```json
{
  "mode": "measurement",
  "cache": "/abs/path/paid-cache",
  "baselineSource": "/abs/path/baseline-checkout",
  "capUsd": 0.5,
  "proposal": { "expansionModel": "vendor/model", "rerankModel": null }
}
```

- `cache`: both systems use this cache. The stock baseline runs behind a local
  HTTPS proxy, which caches its embeddings and bills them from usage.
- `baselineSource` lets the preflight run the baseline's own chunker. A
  document with an input over 8,191 tokens is skipped for both systems before
  anything is sent. A document the provider rejects is isolated and skipped,
  and the baseline prepare is retried without it.
- `proposal`, measurement only: replaces the expansion or rerank model. `null`
  turns the stage off. With rerank off, the fused order stands, with no score
  cut-off or abstention. Cache keys include the model ID, so variants never
  share expansion or rerank results. A model without a frozen price gets the
  listed price, from a free public lookup, as its bound.
- Before any network call, the preflight prints its estimate and stops if the
  estimate is over the cap, with $0 spent. After setup, a dry run against the
  prepared index drops searches the cache already answers.
- The summary carries `preflight` (estimates) and `costs`: billed cached and
  paid calls per call type, and per system and phase. `spending.chargedUsd` is
  cap accounting. It is the billed cost plus frozen upper bounds for attempts
  with no known bill, so it is not a bill.

To rescore a run against an earlier review:

```sh
bun scripts/retrieval-eval/rescore.ts CONFIG.json STORAGE/observations-ID.json REVIEW.json
```

To read the key's usage, or the billed cost of saved generation IDs:

```sh
bun scripts/retrieval-eval/key-usage.ts
bun scripts/retrieval-eval/key-usage.ts generations IDS.json
```

## Paid passes checked

Each proposal search pays for one expansion and one rerank. The baseline pays
for neither. Across runs and variants, the cache answers any repeated call. The
ablation scripts replay saved responses offline, and the preflight and dry run
send nothing. No redundant paid pass remains. Two kinds of waste are left:

- A search that fails keeps only its successful calls, so its rerun pays again
  for the rest.
- A rerank or expansion attempt that times out may be billed without a
  response.

[#22]: https://github.com/iglo-tech/iglo.memory/pull/22
[#26]: https://github.com/iglo-tech/iglo.memory/pull/26
