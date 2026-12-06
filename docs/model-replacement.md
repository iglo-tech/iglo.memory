# Replacing a provider model

Search depends on provider models pinned as constants in
[`src/config.ts`](../src/config.ts):

| Constant               | Stage                     | Pinned                           |
| ---------------------- | ------------------------- | -------------------------------- |
| `DEFAULT_MODEL`        | embeddings                | `qwen/qwen3-embedding-8b` (v0.1) |
| `DEFAULT_RERANK_MODEL` | reranking                 | `mongodb/rerank-2.5` (U20)       |
| `EXPANSION_ENABLED`    | query expansion on or off | `false` (U20)                    |
| `EXPANSION_MODEL`      | expansion, when on        | `openai/gpt-6-luna` (U20)        |
| `EXPANSION_EFFORT`     | its reasoning effort      | `none` (U20)                     |

Each is an exact OpenRouter model ID from the
[model list](https://openrouter.ai/api/v1/models), never a `-latest` or `~`
alias or an unlisted legacy ID, so a provider cannot change the model under
the product. When a model is deprecated, repriced or beaten, replacing it is a
one-line change plus one cached evaluation run. Embedding models are not
covered here: a new embedding model needs a new index and its own abstention
calibration. The [U20 results](evaluation/model-replacement-results.md) are a
worked example of every step below.

## Override in the configuration

When OpenRouter retires or renames the reranker or the judge before a release
replaces it, a user does not need to wait: set the model in
`.agent/memory.json`, any exact OpenRouter model ID.

```json
{
  "project": "my-app",
  "embedding": { "model": "qwen/qwen3-embedding-8b" },
  "retrieval": { "model": "cohere/rerank-v3.5" },
  "judge": { "model": "openai/gpt-6-luna" }
}
```

Nothing is evaluated for an override, so search treats it as uncalibrated.
Another `retrieval.model` turns off the score cutoff and the abstention rule
(on the pinned reranker's scale) and with them the judge: search returns the
reranker's best passages with `confidence: "unrated"`. Another `judge.model`
keeps the rule, and an answer kept only because that judge said so is
`unrated`, not `low`; when it says no passage answers, search abstains, as with
the pinned judge. Paid-cache keys carry the model ID. Remove the setting to
go back to the pinned default. The replacement in code, below, remains the way
to change a default for everyone.

## 1. Screen expansion candidates

Send the production expansion request (prompt, strict schema, parameters) for
48 public questions per candidate. Choose candidates that list
`structured_outputs` and `reasoning` in their supported parameters, at a price
similar to the current model. Use the lowest reasoning effort a model accepts
(`none`; some require `minimal`).

```sh
export IGLO_MEMORY_CACHE_DIR=/abs/scratch/cache
bun scripts/retrieval-eval/expansion-screen.ts screen.json \
  docs/evaluation/model-screen-queries.jsonl \
  vendor/model-a@none vendor/model-b@minimal openai/gpt-6-luna@none
```

About $0.005 per candidate. Each row records the outcome (`ok`, `maxItems`,
`schema`, `envelope`, `http`), literal-check drops, time, billed cost, the
answering model ID and the raw output. Keep candidates with 48/48 `ok`, few
drops and an answering ID equal to the requested one. Read the `hyde`
passages of the unsupported questions (g40–g50, u03–u18): a passage must
describe the topic, never state a value or advice in its place. Check how many
providers serve each finalist
(`https://openrouter.ai/api/v1/models/MODEL/endpoints`); one provider is an
outage risk.

## 2. Measure the finalists

For g01–g50, run a cached measurement with the
[paid-call cost](evaluation/paid-call-cost.md#running-a-measurement) config
and a `proposal` variant:

```json
{ "proposal": { "expansionModel": "vendor/model", "expansionEffort": "none" } }
```

`rerankModel` replaces the reranker the same way; `null` turns a stage off.
The run reports billed cost and per-search process latency, and reuses every
screened call. Then capture the synthetic Polish notes (both layouts, see
[dog-food set](evaluation/dogfood-pl/README.md)) and, locally only, any private
set, with the same variant in the environment:

```sh
IGLO_EVAL_EXPANSION_MODEL=vendor/model IGLO_EVAL_EXPANSION_EFFORT=none \
  bun scripts/retrieval-eval/abstention-capture.ts notes.json \
  docs/evaluation/dogfood-pl/questions.jsonl notatki=/abs/notes-root
```

Capture g01–g50 too, on a copy of the run's proposal roots: everything is
cached, so it costs nothing. `IGLO_EVAL_EXPANSION_MODEL=off` turns expansion
off and `IGLO_EVAL_RERANK_MODEL=off` turns rerank off; an unset variable runs
the product's own stage. Then score every set against the current
model's captures:

```sh
bun scripts/retrieval-eval/variant-report.ts \
  --fresh RUN.json --baseline BASELINE_SUMMARY.json \
  --review docs/evaluation/retrieval-v2-heldout3-run/review.json \
  --g-reference g-current.json \
  g=g-new.json notes=notes-new.json notes-flat=flat-new.json
```

It prints useful@8 and nDCG@8 with paired intervals against the reference,
answerable questions left empty and unsupported questions with results per
set, expansion failures and drops, latency and billed cost. Displayed excerpts
that the review never graded count as grade 0 and are listed; grade them only
when a decision depends on them, and record that you did.

## 3. A new reranker needs its own thresholds

Rerank scores have no common scale, so the cutoff and abstention thresholds in
`src/search.ts` belong to one reranker. Fit them from the captures and score
with the fitted rule:

```sh
bun scripts/retrieval-eval/variant-fit.ts rule.json g=g.json notes=notes.json notes-flat=flat.json
bun scripts/retrieval-eval/variant-report.ts --rule rule.json ...
```

The fit prints a leave-one-set-out check; trust it over the in-sample counts.

`topicScore` is not fitted. The rule file copies the shipped value (0.61,
chosen for `mongodb/rerank-2.5`) and lists it under `unfitted`. On another
reranker's scale it can be meaningless. Look at the open and permission
questions in the report (`questionKind` in `src/question.ts`). Either set a
value from that reranker's answered and unsupported open and permission
questions, or remove the field, so that the lifts alone decide.

## 4. Gates

Switch only when all of these hold against the current model:

- useful@8 and nDCG@8 on g01–g50: no loss beyond the paired 95% interval;
- g unsupported questions with results: at most 1 of 11;
- answerable questions left empty: no worse on the synthetic notes or the
  private set (at most 1 of 55 there);
- no rise in expansion failures or literal-check drops;
- p95 latency and billed cost per search: report both; prefer the cheaper
  option when quality is equal.

## 5. Switch

1. Change the constant in `src/config.ts`. The paid-call cache keys every
   expansion by the hash of the whole request, model and prompt included, and
   every rerank by its model, so a new model never reuses an old answer; no
   cache version needs a bump. The same holds for any prompt change in
   `src/expansion.ts`. A change in what search returns also bumps
   `RETRIEVAL_REVISION` in `src/search.ts`.
2. For a new reranker, set its fitted thresholds in `src/search.ts`
   (`MINIMUM_SCORE`, `ABSTENTION`), and a checked or removed
   `topicScore` (step 3). Do not add the old reranker's ID to
   `LEGACY_RERANK_MODELS` in `src/config.ts`: `validateConfig` maps every ID
   on that list to `DEFAULT_RERANK_MODEL`, so the list is only for earlier IDs
   of the same model. A config that pins the old reranker in
   `retrieval.model` should fail with `CONFIG_INVALID` instead of being
   silently reranked by a different model under thresholds fitted for
   another one.
3. Update the model names in [how it works](how-it-works.md#what-providers-receive)
   and the README, add a dated entry to [decisions](decisions.md) and the
   numbers to `docs/evaluation/`.
4. Run `sh scripts/check.sh` and `sh scripts/build.sh` locally before pushing.

## Turning expansion back on

Expansion is off because it measured no better than the original question
alone ([decision](decisions.md#turn-query-expansion-off-2026-12-03)). Turn it
on only for a set where an evaluation shows it helps: measure that set with a
`proposal.expansionModel` variant against an expansion-off run, through the
gates above. If it passes, set `EXPANSION_ENABLED` to `true`, bump
`RETRIEVAL_REVISION`, and screen the pinned `EXPANSION_MODEL` again first:
its price, providers and output may have changed since U20.
