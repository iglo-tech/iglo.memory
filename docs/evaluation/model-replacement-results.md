# Model replacement results (U20, 2026-12-03)

Roadmap U20: `openai/gpt-5.6-luna`, the query-expansion model, is being
deprecated. This records the screen of replacement models, the full
measurement of the finalists, the expansion and rerank ablations and five
other rerankers. Decision:
[turn query expansion off](../decisions.md#turn-query-expansion-off-2026-12-03).
Procedure to repeat it: [model replacement](../model-replacement.md).

## Sets

- **g:** g01–g50 of the [third held-out set](retrieval-v2-heldout3-results.md)
  (39 answerable, 11 unsupported) over the iglo, uv and Fastify corpora. It was
  observed before and counts as development data.
- **notes, notes-flat:** the [synthetic Polish notes](dogfood-pl/README.md) in
  both layouts, 65 questions each (45 answerable, 20 unsupported).
- **private:** a private real-world Polish notes corpus, 66 queries (55
  answerable, 11 unsupported). Run locally only; its content, queries, file
  names and labels stay outside the repository. Only aggregates are given.

Columns: **AE**, answerable questions left empty; **UN**, unsupported questions
with results. Gates: g useful@8 and nDCG@8 lose nothing beyond the paired 95%
interval; g UN at most 1 of 11; AE no worse on the notes and at most 1 of 55
on the private set.

g useful@8 and nDCG@8 are rescored here from captures, with excerpts that the
held-out review never graded counted as grade 0 (the review graded v0.1.x
output). The values therefore sit below the recorded 0.744 and 0.437, and a
variant that shows new excerpts is penalised, never favoured. Compare only
within these tables. No decision depended on an ungraded excerpt, so none were
graded.

## 1. Expansion screen

The production expansion request for 48 public questions
([`model-screen-queries.jsonl`](model-screen-queries.jsonl): 28 from g, 20
from the synthetic notes; 17 unsupported), one call per model and question,
through the paid-call cache. Every candidate below returned 48 of 48 valid
responses and answered under the exact requested ID, and no HyDE passage
invented a value for an unsupported question. Drops are generated variants
that the literal check rejects (search drops them; more drops means fewer
usable variants). Latency is per call, uncached calls only. Providers is the
number of OpenRouter endpoints for the model, checked for the finalists and
the single-provider cases; blank is not checked.

Original prompt:

| Model, reasoning effort                 | Drops / variants kept | p50 / p95 s | $ per call | Providers |
| --------------------------------------- | --------------------- | ----------- | ---------- | --------: |
| openai/gpt-5.6-luna, low (v0.1.5)       | 6 / 198               | 1.95 / 2.67 | 0.000222   |         3 |
| openai/gpt-6-luna, none                 | 7 / 187               | 1.06 / 1.50 | 0.000089   |         4 |
| openai/gpt-6-luna, low                  | 6 / 209               | 1.67 / 3.19 | 0.000114   |         4 |
| deepseek/deepseek-v4.1-flash-1017, none | 12 / 210              | 1.14 / 2.35 | 0.000084   |        37 |
| tencent/hy4-flash, none                 | 7 / 200               | 1.04 / 4.58 | 0.000032   |         4 |
| google/gemini-3.1-flash-lite, none      | 9 / 226               | 1.08 / 1.43 | 0.000318   |           |
| meta/muse-ember, minimal                | 7 / 175               | 1.69 / 3.96 | 0.000136   |           |
| inclusionai/ling-3.1-flash, none        | 11 / 203              | 2.68 / 6.81 | 0.000038   |         1 |
| minimax/minimax-m3.1-flash, minimal     | 13 / 203              | 1.22 / 4.47 | 0.000083   |         9 |
| mistralai/mistral-small-2603, none      | 15 / 203              | 1.16 / 1.69 | 0.000066   |         1 |
| z-ai/glm-5.3-flash, minimal             | 17 / 190              | 1.54 / 5.63 | 0.000072   |           |
| ibm-granite/granite-4.2-8b, none        | 19 / 198              | 1.16 / 1.60 | 0.000024   |         1 |
| xiaomi/mimo-v2.6-flash, none            | 19 / 196              | 1.87 / 3.96 | 0.000047   |           |
| upstage/solar-mini-4-5, none            | 21 / 182              | 0.97 / 1.67 | 0.000008   |         1 |
| thinkingmachines/inkling-2-mini, none   | 21 / 206              | 1.46 / 5.15 | 0.000054   |           |
| qwen/qwen3.8-flash, none                | 27 / 184              | 1.63 / 2.56 | 0.000108   |         1 |
| nvidia/nemotron-3.5-lightning, none     | 46 / 164              | 0.39 / 2.66 | 0.000021   |           |

Dropped from the screen:

- `anthropic/claude-haiku-5.5`: 30 of 48 responses exceed an array cap
  (`maxItems`), at $0.000163 per call. Clipping would save them, but at a
  higher price than the finalists, so it was not pursued.
- MiniMax, Muse Ember and GLM reject reasoning `none` ("reasoning is
  mandatory") and were screened at `minimal`.
- `inference-net/schematron-v2-turbo`: no endpoint supports the required
  parameters (HTTP 404).
- Granite's hypothetical passage for "jaki jest NIP firmy" (what is the
  company's tax ID) describes finding it "without revealing confidential
  data", which is gatekeeping. Gemini Flash Lite turned "what is the Coolify
  panel password" into credentials and access management, the drift the
  prompt forbids, at the highest price screened. Both are out regardless of
  their drop counts.

Literal drops rank the candidates: gpt-6-luna at `none`, DeepSeek V4.1 Flash
and Tencent Hy4 Flash went on, with gpt-6-luna at `low` for comparison.

**Prompt change.** The password example in the prompt read like a refusal (see
the decision). After rewording it, the finalists were screened again:

| Model, reasoning effort                 | Drops / variants kept | p50 / p95 s | $ per call |
| --------------------------------------- | --------------------- | ----------- | ---------- |
| openai/gpt-6-luna, none                 | 1 / 213               | 1.13 / 1.44 | 0.000095   |
| openai/gpt-6-luna, low                  | 8 / 216               | 1.52 / 2.57 | 0.000116   |
| deepseek/deepseek-v4.1-flash-1017, none | 14 / 206              | 1.21 / 2.43 | 0.000087   |
| tencent/hy4-flash, none                 | 10 / 191              | 1.02 / 3.56 | 0.000034   |

All four keep "password", "NIP" and "phone" (and their Polish forms) as
written in every variant.

## 2. Expansion finalists, ablations and rerank off

With rerank-2.5 and the shipped thresholds. v0.1.5 is gpt-5.6-luna at `low`
with the old prompt; the others use the new prompt.

| Variant                   | g useful@8 | g nDCG@8 (Δ, 95% interval)       | g AE / UN   | notes AE / UN | flat AE / UN | private AE / UN | Expansion failures, drops       |
| ------------------------- | ---------- | -------------------------------- | ----------- | ------------- | ------------ | --------------- | ------------------------------- |
| v0.1.5: gpt-5.6-luna, low | 0.692      | 0.419                            | 1/39, 1/11  | 1/45, 1/20    | 0/45, 5/20   | 1/55, 0/11      | 1 of 50 in the g run; 20 / 1074 |
| gpt-6-luna, none          | 0.692      | 0.420 (+0.001, −0.004 to +0.006) | 1/39, 1/11  | 1/45, 1/20    | 0/45, 5/20   | 1/55, 0/11      | 0; 8 / 1054                     |
| gpt-6-luna, low           | 0.692      | 0.420 (+0.001, −0.004 to +0.006) | 1/39, 1/11  | 2/45, 1/20    | 0/45, 5/20   | 1/55, 0/11      | 0; 17 / 1138                    |
| deepseek-v4.1-flash, none | 0.692      | 0.420 (+0.001, −0.004 to +0.006) | 1/39, 1/11  | 1/45, 1/20    | 0/45, 5/20   | 1/55, 0/11      | 0; 28 / 1080                    |
| hy4-flash, none           | 0.692      | 0.420 (+0.001, −0.004 to +0.006) | 1/39, 1/11  | 1/45, 1/20    | 0/45, 5/20   | 1/55, 0/11      | 0; 20 / 961                     |
| **Expansion off**         | 0.692      | 0.424 (+0.005, −0.000 to +0.012) | 1/39, 1/11  | 1/45, 1/20    | 0/45, 5/20   | 1/55, 0/11      | none possible                   |
| Rerank off (gpt-6-luna)   | 0.667      | 0.383 (−0.036, −0.074 to −0.005) | 0/39, 11/11 | 0/45, 20/20   | 0/45, 20/20  | 0/55, 11/11     | —                               |

Δ is against v0.1.5, paired over g questions. The gpt-6-luna `low` run had one
transient embedding failure on the notes, which the AE count includes.
Expected-file coverage on the private set (an answer's labelled file in the
top eight / top three): expansion off 0.994 / 0.927, gpt-6-luna and gpt-5.6-luna
0.989 / 0.927, rerank off 0.906 / 0.784.

Expansion off and gpt-6-luna at `none` return the same top eight for 33 of 50
g questions and the same first result for 49; every difference is in the uv
and Fastify corpora. On the private set the first result is the same for all 66. Passages per corpus: notes 29, notes-flat 19, iglo 47, uv 224, private
230, Fastify 740. The reranker reads up to 40 fused candidates, so on the
small corpora the original question's lists already cover the answer.

**Latency and cost per search.** Measured per call on g (fresh measurement
runs, `scripts/retrieval-eval/fresh-run.ts`) and per search in process on the
private set and the notes (`abstention-capture.ts`, uncached calls only).
Embedding calls cost under $0.000002 per search and are left out.

| Variant                   | Expansion $ / call | Rerank $ / call | $ / search | Expansion p95 s | Search p95 s, private / notes | g process p95 s |
| ------------------------- | ------------------ | --------------- | ---------- | --------------- | ----------------------------- | --------------- |
| v0.1.5: gpt-5.6-luna, low | 0.000246           | 0.000478        | 0.000724   | 3.05            | not timed                     | 7.87            |
| gpt-6-luna, none          | 0.000099           | 0.000478        | 0.000577   | 1.46            | 5.14 / 4.61                   | 5.71            |
| gpt-6-luna, low           | 0.000125           | 0.000480        | 0.000605   | 2.90            | 6.24 / 7.78                   | 6.58            |
| deepseek-v4.1-flash, none | 0.000099           | 0.000477        | 0.000576   | 2.93            | 4.90 / 4.30                   | 5.00            |
| hy4-flash, none           | 0.000034           | 0.000483        | 0.000517   | 3.07            | 5.48 / 5.63                   | 6.83            |
| **Expansion off**         | —                  | 0.000499        | 0.000499   | —               | 0.67 / 0.67                   | —               |

The g process time includes starting the search process; the in-process
search time does not. Expansion adds its own call and an embedding call for
the generated variants, about 2 s at the median.

## 3. Rerankers, expansion off

Each reranker has its own score scale, so each got its own cutoff and
abstention thresholds, fitted on all four sets
(`scripts/retrieval-eval/variant-fit.ts`, objective 2 × AE rate + UN rate).
Counts are in sample; the leave-one-set-out column refits without a set and
applies the rule to it. Every reranker is served by one provider.

| Reranker                 | $ / search | Rerank p95 s, private | g useful@8 | g nDCG@8 (Δ vs rerank-2.5) | g AE / UN  | notes AE / UN | flat AE / UN | private AE / UN | Left out: AE, UN (g; private) |
| ------------------------ | ---------- | --------------------- | ---------- | -------------------------- | ---------- | ------------- | ------------ | --------------- | ----------------------------- |
| **rerank-2.5** (shipped) | 0.000499   | 0.61                  | 0.692      | 0.424                      | 1/39, 1/11 | 1/45, 1/20    | 0/45, 5/20   | 1/55, 0/11      | 1/39, 4/11; 5/55, 2/11        |
| mongodb/rerank-3         | 0.000499   | 0.56                  | 0.641      | 0.389 (−0.013)             | 4/39, 0/11 | 0/45, 3/20    | 0/45, 5/20   | 3/55, 1/11      | 4/39, 0/11; 6/55, 3/11        |
| cohere/rerank-5-pro      | 0.000481   | 1.20                  | 0.692      | 0.429 (+0.005)             | 1/39, 1/11 | 3/45, 1/20    | 3/45, 5/20   | 1/55, 2/11      | 1/39, 1/11; 1/55, 2/11        |
| mongodb/rerank-3-lite    | 0.000200   | 0.70                  | 0.667      | 0.404 (−0.020)             | 4/39, 0/11 | 0/45, 3/20    | 0/45, 7/20   | 4/55, 3/11      | 10/39, 0/11; 6/55, 4/11       |
| mongodb/rerank-2.5-lite  | 0.000200   | 0.50                  | 0.641      | 0.396 (−0.004)             | 2/39, 1/11 | 2/45, 2/20    | 3/45, 6/20   | 3/55, 1/11      | 2/39, 2/11; 7/55, 3/11        |
| cohere/rerank-5-fast     | 0.000206   | 0.85                  | 0.692      | 0.426 (+0.002)             | 1/39, 3/11 | 0/45, 2/20    | 3/45, 6/20   | 3/55, 3/11      | 1/39, 6/11; 4/55, 3/11        |

The rerank-2.5 fit (cutoff 0.397, lift 0.026, open lift −0.086, confident
0.81) reproduces the shipped rule's counts on every set, so the shipped
thresholds stay. Its leave-one-set-out results show how thin the calibration
is without d, h and f: refitted without g it lets 4 of 11 g unsupported
questions through, and without the private set it leaves 5 of 55 private
answers empty. The other rerankers miss a gate even in sample. Rerankers with
many ungraded excerpts (Cohere: 103 and 124 of up to 400 shown on g) may be scored low
on useful@8, but each also fails an abstention gate, which ungraded excerpts
do not affect.

`voyageai/rerank-2.5`, the ID up to v0.1.5, is an unlisted alias of the
listed `mongodb/rerank-2.5`: on g01–g50 both return the same candidate order
and identical scores for all 50 questions, at the same price.

## Cost of this evaluation

Billed by OpenRouter for all of U20: $0.918 (key usage before and after,
2026-12-03 17:29–18:40 UTC). The responses' own `usage.cost`, as logged by the
screen, the captures and the measurement runs, adds up to $0.909; the rest is
probes and failed requests outside those logs. The screen cost $0.087, the
measurement runs $0.133 and the captures $0.688.

**Ranking of the expansion finalists**, if expansion is turned back on: all
four tie on quality, so p95 latency decides, then cost. gpt-6-luna at `none`
has the lowest expansion p95 (1.46 s against 2.9–3.1 s) and the fewest drops
(8 of 1054 variants, against 20–28). Hy4 Flash is the cheapest ($0.000034 per
call) but has the slowest tail. DeepSeek V4.1 Flash has the most providers
(37) and matches gpt-6-luna's price. gpt-6-luna at `low` costs more and
drops more than at `none`.
