# Answer scoring

Scores a free-text answer against a reference answer with a small model
(roadmap [N2](../../roadmap-after-1.0.md#n2-automatic-answer-scoring-against-a-reference)).
It is evaluation tooling: the product does not use it.

**Status: built, awaiting calibration.** Two people still have to label the
set below. Until the thresholds are met on their labels, do not report a score
from this scorer as a result. Human-adjudicated frozen evaluations stay the
release gate either way.

## The scorer

`scripts/retrieval-eval/answer-scoring.ts`, model `anthropic/claude-haiku-5.5`.

- **Input:** the question, the reference and the answer. The request is built
  from those three fields only, so the scorer never sees an arm, a passage or
  another answer.
- **Output:** strict JSON, `{ "verdict": "correct" | "incorrect" | "abstained" }`.
  Any other response is a failure, is not cached and is asked again on a rerun.
- **`NOT IN NOTES`:** an answer that is exactly this phrase is `abstained`
  without a model call. The model recognizes abstentions in other words. When
  the reference is `NOT IN NOTES`, `correct` is not an allowed verdict.
- **Accuracy:** an answer is right when its verdict is `correct`, or
  `abstained` if the reference is `NOT IN NOTES`.
- **Cost:** a preflight estimate stops the run above `--cap` (default $0.25).
  Calls go through the paid-call cache, and the bill is each response's
  `usage.cost`.

```sh
bun scripts/retrieval-eval/answer-scoring.ts ANSWERS.jsonl OUT.json
```

Each line of `ANSWERS.jsonl` is `{ "id", "question", "reference", "answer" }`.

## The calibration set

The pilot asked `openai/gpt-6-luna` 34 questions under three arms (closed book,
`iglo.memory search` output, every note), 102 answers in all. The questions are
a seeded choice spread over every slice of two public sets: 17 from held-out 3
(fastify and uv) and 17 from the [dog-food notes](../dogfood-pl/README.md),
which are synthetic and mostly Polish. Five have no answer in the notes. When
two arms gave the same answer to a question, it is labelled once, so people see
**94 items**. The answers are shuffled and carry no arm.

Billed on 2026-12-22, from `usage.cost`: $0.2137 for the reader, $0.0068 for 34
searches, $0.0028 to prepare fastify and uv, and $0.0170 for scoring. Scoring
all items costs about $0.0056; it ran three times because the rules and
references changed after review, plus six single calls. `billed` in
`scores.json` covers only the last run, where most calls came from the cache.
Another 18 embedding requests (hedged or timed out) returned no bill, so their
cost is unknown; so is that of two searches that failed and were repeated. The
verdicts in `scores.json` mean nothing until the calibration is done.

| File                                 | Content                                                   |
| ------------------------------------ | --------------------------------------------------------- |
| [references.jsonl](references.jsonl) | One reference answer per question                         |
| [label.html](label.html)             | The labelling page                                        |
| [set.json](set.json)                 | The blinded items: question, reference, answer, opaque ID |
| [key.json](key.json)                 | The arm and slice behind each item. **Not for labellers** |
| [scores.json](scores.json)           | The scorer's verdicts. **Not for labellers**              |

An agent wrote the references from the reviewed evidence labels, and other
agents checked them. Each holds only what its question asks for, because an
answer must state every fact in the reference. No person has checked them yet,
so the page has a box for a reference that looks wrong. `report` lists those
items.

## What the two people do

Both need to read Polish and English: half of the questions are about the mostly
Polish notes.

1. Each person opens `label.html` in a browser (download it; it works offline),
   picks labeller A or B, and labels every item. The rules are on the page, and
   they are the scorer's rules. Keys 1, 2 and 3 pick a verdict, and progress is
   kept in the browser.
   Do not open `key.json` or `scores.json`, discuss items or ask an AI model.
2. Each person presses **Save labels** and gets `labels-A.json` or
   `labels-B.json`.
3. Make the page for the items they labelled differently, and settle those
   together on it. It saves `labels-consensus.json`.

   ```sh
   bun scripts/retrieval-eval/answer-calibration.ts disagreements \
     docs/evaluation/answer-scoring labels-A.json labels-B.json disagreements.html
   ```

4. Compute the result. Leave out the last file if there were no disagreements.

   ```sh
   bun scripts/retrieval-eval/answer-calibration.ts report \
     docs/evaluation/answer-scoring labels-A.json labels-B.json labels-consensus.json
   ```

If either person ticked "The reference looks wrong" (`referencesDoubted` in the
report), check that reference against the notes. When it is wrong, do not adopt
the scorer on these labels: correct the reference, make the set again, score it
again and label it again.

Labels made by a model are not human labels, and must never be saved as such.

## Thresholds

The scorer is adopted when both hold (`adoptable` in the report):

- **Cohen's κ** between the scorer and the two people's consensus is at least
  0.8, over all answers and the three verdicts.
- **No arm's accuracy** differs by more than 3 points between the scorer and
  the consensus. An arm has 34 answers, so this allows one net error per arm.

The report also gives κ between the two people, κ without the exact
`NOT IN NOTES` answers that no model scored, a confusion table, and accuracy
per slice. These inform; they are not gates.

Repeat the calibration when the scorer's model or prompt, or the reader prompt,
changes. `test/answer-calibration.test.ts` fails when the committed set no
longer matches them.

## Making the set again

In a fresh checkout, first run `bun install --frozen-lockfile`,
`bun run tokenizers` and `sh scripts/native.sh`. Materialize the held-out 3
corpus ([steps](../README.md#corpus-and-reproduction), with
`corpus-heldout3.json`) and copy the dog-food notes, as in
[Capture and fit](../dogfood-pl/README.md#capture-and-fit). Each of the three
roots needs its own Git repository and configuration before `prepare`:

```sh
# Run for each project: fastify, uv and notatki.
project=fastify root=ROOT
mkdir -p "$root/.agent/decisions"
printf '{"project":"%s","embedding":{"model":"qwen/qwen3-embedding-8b"}}\n' "$project" \
  > "$root/.agent/memory.json"
git -C "$root" init -q
(cd "$root" && iglo.memory prepare)
```

Then, from this repository:

```sh
out=docs/evaluation/answer-scoring
bun scripts/retrieval-eval/answer-pilot.ts "$TMPDIR/pilot" "$out" \
  fastify=ROOT uv=ROOT notatki=ROOT
bun scripts/retrieval-eval/answer-scoring.ts "$TMPDIR/pilot/answers.jsonl" "$out/scores.json"
bun scripts/retrieval-eval/answer-calibration.ts page "$out" "$out/label.html"
bun run format
```

A label file, and the progress kept in the browser, is bound by a hash to the
set, the reader and the scorer's model and prompt. When any of them changes, the
old labels are refused.
