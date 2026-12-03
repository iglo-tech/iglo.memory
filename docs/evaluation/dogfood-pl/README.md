# Dog-food evaluation set (synthetic Polish notes)

A stand-in for the owner's private personal-knowledge repository: terse bullet
notes, mostly Polish with some English, about products, deploys, people's
feedback and decisions, preferences and infrastructure. All content is
synthetic. It calibrates the search abstention rule
([decision](../../decisions.md#abstain-less-recall-first-lift-threshold-2026-12-03)).

- `notes/.agent/knowledge/`: 13 note files with headed sections.
- `notes-flat/.agent/knowledge/`: the same facts as one running bullet list
  per file, plus filler bullets, so one passage mixes many unrelated notes.
- `questions.jsonl`: one question per line.

## Questions

```json
{"id":"p02","query":"co Kuba mówił o decyzjach licencyjnych","answerable":true,"slice":"analogue","evidence":["Kuba o licencjach","lumo.notes na MIT zamiast Apache"]}
{"id":"u02","query":"co Marek mówił o licencjach","answerable":false,"slice":"near-miss"}
```

- `evidence` (answerable only): text snippets that answer the question. Each
  must occur exactly once across each layout's notes. A returned passage is
  useful when it contains any of them, and each snippet is one evidence unit.
- `slice`: free label. Answerable slices used so far are `analogue` (close
  analogues of the two real failures), `person-said` ("co X mówił o Y"),
  `deploy`, `short`, `english`, `yes-no` (permission and policy questions:
  "czy wolno", "czy mogę", "can I", "should I"), `how-to` ("jak deployować X",
  "how do I X") and `other`. Unsupported questions use
  `near-miss` (the topic is in the notes, the asked fact is not) or `unrelated`.

To add a question, append a line with a new ID and run
`bun test test/dogfood-questions.test.ts`, which checks the format and the
evidence snippets.

## Capture and fit

Each search is paid (about $0.00075). Copy a layout to scratch space, because
the CLI resolves the enclosing Git worktree. Then prepare it and capture:

```sh
root="$TMPDIR/notatki"
mkdir -p "$root/.agent/decisions"
cp -r docs/evaluation/dogfood-pl/notes/.agent/knowledge "$root/.agent/"
printf '{"project":"notatki","embedding":{"model":"qwen/qwen3-embedding-8b"}}\n' > "$root/.agent/memory.json"
git -C "$root" init -q
(cd "$root" && iglo.memory prepare)
bun scripts/retrieval-eval/abstention-capture.ts "$TMPDIR/notes.json" \
  docs/evaluation/dogfood-pl/questions.jsonl notatki="$root"
```

The capture skips questions that are already in its output file, so only new
questions are paid for. Do the same for `notes-flat`, and capture g01–g50 with
the labels file `retrieval-v2-heldout3-labels.json` and roots for `iglo`,
`fastify` and `uv`. Then rebuild the data file and refit:

```sh
bun scripts/retrieval-eval/abstention-recall-data.ts docs/evaluation/abstention-recall.json \
  g="$TMPDIR/g.json" notes="$TMPDIR/notes.json" notes-flat="$TMPDIR/notes-flat.json"
bun run format
bun scripts/retrieval-eval/abstention-recall-fit.ts
```

Use project name `notatki` for both layouts, as the recorded run did: it is part
of each passage's context and so affects its scores.
