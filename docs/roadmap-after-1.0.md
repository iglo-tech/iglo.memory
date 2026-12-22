# After 1.0.0: specifications

Written 2026-12-10. These are candidates for after the 1.0.0 release, not
scheduled work. They come from a comparison with
[Memorilla](https://github.com/snap-stanford/memorilla) (Stanford SNAP,
[arXiv 2610.21375](https://arxiv.org/abs/2610.21375)) and a literature review.
Each item is summarized in the [roadmap](roadmap.md#after-100) as N1–N7.
The owner decided the open questions of N4, N6 and N7 on 2026-12-22
([decision](decisions.md#after-100-n4-n6-and-n7-2026-12-22)).

Memorilla trains a neural module that compresses a whole document collection
into 16 memory tokens for a frozen decoder (Qwen3-8B). The decoder answers
from those tokens. iglo.memory returns quoted passages with their source to
the agent, which answers itself. The architecture does not carry over:
Memorilla's tokens can only be read by the decoder the module was trained
with, so a smaller model would answer instead of the agent, with no source to
check, no abstention and no quoted evidence. What carries over are its
evaluation methods and some of its findings about where retrieval fails.

Every item below states its evidence, the design that evidence implies, how
it is measured, and when to stop. Numbers from other papers are quoted as
their authors report them. Internal numbers cite the file they come from.

## Order and dependencies

| ID  | Item                                                        | Depends on | Effort | Owner decision                      |
| --- | ----------------------------------------------------------- | ---------- | ------ | ----------------------------------- |
| N1  | End-to-end answer evaluation with four baselines            | N2         | M      | None needed                         |
| N2  | Automatic answer scoring against a reference                |            | S–M    | None needed                         |
| N3  | Synthetic question sets: multi-fact, implicit and near-miss | N2         | M      | None needed                         |
| N4  | Compound questions: rerank per part, cover every part       | N3         | M      | Approved if N3 shows the gap        |
| N5  | Scaling profile of startup and search                       |            | S      | None needed                         |
| N6  | A lower-trust session source next to the agent's notes      | N1, N3     | M      | Not now; reconsider after N1 and N3 |
| N7  | A usage signal so agents can prune and merge their notes    |            | S–M    | Approved                            |

N1, N2 and N3 change only how quality is measured. They come first because
N4, N6 and N7 each have to show a measured gain before they ship. Use the
paid-call cache and `cost-preflight` for every run, as today.

---

## N1. End-to-end answer evaluation with four baselines

### Problem

Every evaluation so far measures retrieval: useful@8, nDCG@8 and recall of
human-labelled evidence (`docs/evaluation/retrieval-v2-heldout3-results.md`).
It does not measure the thing an agent needs: a correct answer, or a correct
"the notes don't say". It also has no answer to the obvious question for small
projects: would the agent do as well by reading every note?

### Evidence

- **Retrieval metrics track answer quality only loosely.** eRAG (Salemi and
  Zamani, [arXiv 2404.13781](https://arxiv.org/abs/2404.13781)) scores
  retrieval by what the reader does with each passage. This raises Kendall's
  τ with end-to-end RAG performance by 0.168–0.494 over standard relevance
  labels.
- **Full context often beats retrieval when it fits.** Li et al. 2024
  ([arXiv 2407.16833](https://arxiv.org/abs/2407.16833)) report average
  scores for full context against RAG with the top 5 chunks: Gemini-1.5-Pro
  49.70 vs 37.33, GPT-4o 48.67 vs 32.60, GPT-3.5 32.07 vs 30.33. RAG fails
  mostly on multi-step, implicit and general questions. LaRA
  ([arXiv 2502.09977](https://arxiv.org/abs/2502.09977), 2,326 cases,
  11 models) finds that neither approach always wins.
- **Length and distractors hurt.** In Lost in the Middle
  ([arXiv 2307.03172](https://arxiv.org/abs/2307.03172)), GPT-3.5 answers
  88.3% with only the relevant document, but 53.8% when it sits in the middle
  of 20 documents. That is below closed book (56.1%). Chroma's Context Rot
  report (July 2025) finds that all 18 models tested degrade as input grows.
  On LongMemEval, focused prompts of about 300 tokens beat full prompts of
  about 113k tokens for every model.
- **Memorilla runs exactly these baselines** with one frozen decoder and one
  scorer: closed book, RAG top-50 and full context. On PersonalizationV4 they
  score 58.30 / 65.78 / 59.12, and on FactKG 65.97 / 78.39 / 80.43. Retrieval
  wins on some sets and loses on others.
- **Our corpora are in the range where full context is feasible.** The private
  real-world Polish notes corpus is 66 files and 68,747 tokens (cl100k,
  measured 2026-12-10). The dog-food notes are 2,746 tokens. Both fit in one
  context window today.

### Design

A harness in `scripts/retrieval-eval/` that asks one pinned reader model each
question under four arms, with the same prompt and settings:

1. **Closed book:** the question only.
2. **iglo.memory:** the `search` JSON exactly as an agent receives it,
   including `found: false`.
3. **Full context:** every indexed note, concatenated in path order, each with
   its path as a header. Skip a corpus that does not fit the reader's window,
   and record that it was skipped.
4. **Lexical:** the eight best passages by our BM25 leg alone. This stands in
   for an agent that greps.

The reader prompt asks for a short answer, or the exact phrase
`NOT IN NOTES`. Record per question: the answer, input tokens, billed cost and
latency. Score with N2.

Question sets: `g` (held-out 3), `f` (fresh), the dog-food set, and the
private corpus (local only, as today). Each answerable question needs one
short reference answer, written from its existing evidence labels. Each
unsupported question's reference is `NOT IN NOTES`.

### Measurement

- **Answer accuracy** on answerable questions, per arm and per slice.
- **Correct abstention** on unsupported questions: the arm says
  `NOT IN NOTES`.
- **Tokens per question** and **billed cost** per arm.
- **Paired differences** between arms, with question bootstrap intervals as
  in existing reports. Clustered by source note where questions share one
  (Miller, [arXiv 2411.00640](https://arxiv.org/abs/2411.00640)).

### What it decides

- If full context matches or beats search on corpora under some size, that
  size becomes a measured fact. It supports a product decision such as
  returning more passages when the whole corpus is small, or a documented
  "below N tokens, read everything" rule in the agent skill.
- If search beats full context, the README can claim it with numbers.
- Either way, it is the end-to-end gate for N4 and N6.

### Limits

At n = 50 with scores near 50%, the 95% interval is about ±14 points.
Existing sets can show large gaps only. N3 supplies the volume for small
ones. The reader is one model. A second reader from another family is a cheap
robustness check on the final comparison only.

### Effort

M. About half is writing reference answers for the existing answerable
questions.

---

## N2. Automatic answer scoring against a reference

**Status, 2026-12-22: built, awaiting calibration.** The scorer, the labelling
set and the calibration script are ready
([answer scoring](evaluation/answer-scoring/README.md)). Two people have not
labelled the set yet, so the scorer is not adopted. The optional embedding
pre-score was left out.

### Problem

Today two reviewers adjudicate every displayed excerpt (548 for held-out 3).
That is the right standard for a release gate, but it is too slow for
iteration and cannot score free-text answers at volume (N1, N3).

### Evidence

Memorilla scores PersonaMem-v2 and PersonalizationV4 by nearest choice. The
reader answers in free text without seeing the options. The answer and five
candidates are embedded, and it is correct when the nearest candidate is the
reference. The literature supports half of this:

- **Hiding the options is well supported.** Chandak et al. 2025
  ([arXiv 2507.02856](https://arxiv.org/abs/2507.02856)) show multiple choice
  can be gamed. A classifier that sees only the options scores 41% on
  MMLU-Pro (chance 10%). Agreement with humans on MATH (Scott's π) is 0.26
  for multiple choice and 0.72 for an LLM judge without a reference, but
  **0.97–0.98 for LLM answer matching against a reference**, even with
  Qwen3-1.7B.
- **Embedding nearest-choice has no published validation against humans.**
  Memorilla reports none. PersonaMem
  ([arXiv 2504.14225](https://arxiv.org/abs/2504.14225)) ranks options by
  log-probability, not embeddings.
- **Reference-free judges have known biases.** MT-Bench
  ([arXiv 2306.05685](https://arxiv.org/abs/2306.05685)) reports over 80%
  agreement with humans, with position, verbosity and self-enhancement bias.
  Judging the Judges ([arXiv 2406.12624](https://arxiv.org/abs/2406.12624))
  finds judges lenient, with scores up to 5 points apart. LongMemEval's
  per-type prompted GPT-4o judge reaches over 97% agreement with experts.
- **Exact match is too strict.** Kamalloo et al. 2023
  ([arXiv 2305.06984](https://arxiv.org/abs/2305.06984)) find that over half
  of exact-match failures are equivalent answers.

### Design

The evidence changes Memorilla's design: the primary scorer is a small LLM
that matches the answer against the reference, not embedding similarity.

- **Input:** the question, the reference answer and the reader's answer.
  Never the arm, the passages or other answers.
- **Output:** strict JSON `{ "verdict": "correct" | "incorrect" |
  "abstained" }`. `abstained` is a separate path: it is correct only when the
  reference is `NOT IN NOTES`.
- **Model:** cheap, pinned, from a different family than the reader, through
  the paid-call cache.
- **Embedding nearest-choice** is optional, as a free pre-score for sets
  that have distractors (N3). It is not the reported metric.

### Calibration before use

Two people label about 100 reader answers, spread over arms and slices. The
scorer is adopted when Cohen's κ against their consensus is at least 0.8 and
no arm's accuracy differs by more than 3 points between scorer and humans.
Repeat when the scorer model or the reader prompt changes. Human-adjudicated
frozen evaluations stay the release gate. N2 does not replace them.

### Effort

S–M.

---

## N3. Synthetic question sets: multi-fact, implicit and near-miss

### Problem

Each frozen set has 50 questions, of which 6 are two-part ("facets"), so
slice results swing with one or two questions. On held-out 3, facets scored
useful@8 0.50 against 0.67–0.83 for the other slices. On the fresh set they
scored 0.833, the best slice (`retrieval-v2-fresh-results.md`). Neither number
says anything reliable. There is no slice for implicit facts that the notes
show but never state, which is exactly where Memorilla shows retrieval losing.

### Evidence

- **Memorilla's PersonalizationV4** is generated in resumable steps: persona,
  topics, 200 chats, questions. Each question needs at least two traits that
  the chats show but never state. Its hard subset is defined empirically, as
  the questions that the decoder gets wrong closed book or with the single
  best retrieved chat. On that subset RAG-50 scores 41.97 and full context
  36.57.
- **LLM-generated questions need human filtering.** LongMemEval
  ([arXiv 2410.10813](https://arxiv.org/abs/2410.10813)) kept about 5% of
  about 1,000 candidates per type, and humans edited about 70% of evidence
  sessions. Its 30 unanswerable questions are answerable ones with a false
  premise. LoCoMo ([arXiv 2402.17753](https://arxiv.org/abs/2402.17753)) also
  generates, then has humans verify.
- **Synthetic sets rank retrievers reliably, but not generators.** Rahmani
  et al. 2024 ([arXiv 2405.07767](https://arxiv.org/abs/2405.07767)) find
  synthetic test collections usable for retrieval evaluation, with a bias
  towards LLM-based systems. van Elburg et al. 2025
  ([arXiv 2508.11758](https://arxiv.org/abs/2508.11758)) find synthetic
  benchmarks rank retriever variants like human-labelled ones, but not
  generator variants. Our comparisons are between retrieval configurations.
- **Filters that work:** PersonaMem drops answers that are longer than the
  others or share keywords with the question, and questions an LLM answers
  without the conversation more than 1 time in 3.
- **Volume:** Miller ([arXiv 2411.00640](https://arxiv.org/abs/2411.00640))
  puts a 3-point difference at about 969 questions with paired analysis.
  Card et al. 2020 ([arXiv 2010.06595](https://arxiv.org/abs/2010.06595)) show
  underpowered comparisons are common in NLP.

### Design

A resumable generator in `scripts/retrieval-eval/` over a materialized corpus
(public corpora only. The private corpus is processed locally, and its output
stays outside the repository).

1. **Fact extraction:** list atomic facts per note, with their line ranges.
2. **Question types:**
   - _single:_ one fact;
   - _two-part:_ two facts from different notes;
   - _implicit:_ an answer that follows from two or more facts that do not
     state it;
   - _identifier:_ an exact name, flag, path or error code;
   - _near-miss:_ an answerable question with one premise changed, so the
     notes no longer answer it.
3. **Reference answer** and evidence line ranges for each question. For N2's
   optional pre-score, four distractors matched in length and form.
4. **Filters:** drop a question the reader answers closed book. Tag one that
   lexical search alone answers, so the set does not reward shortcuts. Drop a
   near-miss the reader still answers from the notes.
5. **Human check:** a person reviews a random 10% of each type, and all
   near-misses. A type whose sample has more than 10% bad questions is
   regenerated, not patched.

Use a generator model from a different family than the reader and the N2
scorer. Group questions by source note, for clustered intervals.

### Measurement

The set is accepted when, on the same retrieval configurations, its ranking
agrees with the human-labelled `g` and `f` sets. Specifically, retrieval v2
must beat the iglo.mem baseline on both, in the same direction and with the
same slice ordering within interval. Target several hundred questions per
corpus, with at least 100 per type that later items depend on (two-part,
implicit, near-miss).

### Effort

M. Generation and filters are mostly prompts and the existing cache. The
human check is the fixed cost.

---

## N4. Compound questions: rerank per part, cover every part

### Problem

A question with two parts ("which port, and who owns the deploy?") needs one
passage per part. A single rerank pass on the whole question may fill all
eight slots with one part. Our own evidence is too small to say whether this
happens (facets 0.50 and 0.833 on two sets of 6). N3 must measure it first.

### Evidence

- **Same embedder, same failure.** Stage-Aware Decomposition
  ([arXiv 2606.08577](https://arxiv.org/abs/2606.08577), June 2026) tests
  Qwen3-Embedding-8B, which we use. Sub-queries hurt first-stage retrieval
  (NDCG@10 70.5 → 68.3, Recall@50 99.9 → 99.0). Reranking each sub-query and
  merging helps (Qwen3-Reranker-8B NDCG@10 73.9 → 79.8, bge-reranker-v2-m3
  +3.9). The authors recommend the full query for retrieval and sub-queries
  only at rerank.
- **Rerankers degrade on multi-condition queries.** MultiConIR
  ([arXiv 2503.08046](https://arxiv.org/abs/2503.08046)) finds that
  retrievers and rerankers both degrade as conditions are added, and
  rerankers more so.
- **Decomposition helps multi-hop retrieval.** Ammann et al. 2025
  ([arXiv 2507.00355](https://arxiv.org/abs/2507.00355)) report +36.7% MRR@10
  on MultiHop-RAG and HotpotQA. On MultiHop-RAG
  ([arXiv 2401.15391](https://arxiv.org/abs/2401.15391)), GPT-4 answers 0.56
  with retrieved chunks and 0.89 with the true evidence: retrieval is the
  bottleneck.
- **Retrieval and compression fail on different questions.** On FactKG, 15.9%
  of questions are answered only by Memorilla and 10.0% only by RAG-50. That
  is a reason to look at coverage, not to adopt compression.
- **Our own history argues for caution.** Query expansion (lexical, vector and
  HyDE variants fed into retrieval) was turned off because no measured set
  gained (roadmap U20). The paper above explains why: variants in first-stage
  retrieval dilute it.

### Design

Retrieval stays as it is: the original question drives cosine and BM25, and
fusion builds the top 40. Only the rerank and the final selection change, and
only for compound questions.

1. **Detect:** a cheap model, through the paid-call cache, returns 1–3
   sub-questions in strict JSON, or one when the question is simple.
   Literal validation as in U8: each sub-question keeps the protected anchors
   of its part, otherwise the question is treated as simple.
2. **Rerank:** the top 40 against the whole question, as today, and against
   each sub-question.
3. **Select:** up to eight passages above the cutoff. Each sub-question first
   gets its best passage, if one passes the cutoff, and the rest are filled in
   whole-question rerank order.
4. **Abstention:** unchanged, judged on the whole question. A part with no
   passage is reported (for example `parts: [{ "question", "found" }]`), so
   the agent knows what the notes do not cover.

A simple question takes exactly today's path, so its output is unchanged.

### Decision: approved, conditionally (2026-12-22)

The roadmap rejects "LLM answer synthesis or agentic multi-query" as a
second workflow, under principle 3 of the PRD ("one search workflow"). This design keeps one workflow and one retrieval pass. It adds a
model call and up to three rerank calls, like the judge (U24) added one. The
owner decided that this is within the principle. The approval is conditional:
build N4 only if N3 shows the gap, and ship it only within the gates below.

### Measurement and gates

Build it only if, on N3's two-part slice, recall of both parts at 8 is at
least 10 points below the single-fact slice, with the interval excluding
zero. Ship it if, on N3 and the frozen sets:

- the two-part slice gains with the interval above zero, both in coverage of
  both parts and in N1 answer accuracy;
- no other slice loses more than 1 point of useful@8;
- unsupported questions gain no results;
- p95 latency grows by at most 1 s and p95 cost by at most $0.0005 per
  search.

Stop if the gain on Voyage rerank-2.5 is not there: the published gains use
other rerankers.

### Effort

M.

---

## N5. Scaling profile of startup and search

### Problem

The README says search is fast up to about 500 notes (3,000 passages), and
larger collections "take longer to start". That rests on two corpora
(`docs/how-it-works.md`, "Startup time and limits": 61 files, 0.49–0.61 s
uncached; 1,461 files, 4.2–7.2 s uncached, 0.94–1.1 s cached) and a 10,000
passage fixture (U16).

### Evidence

Memorilla's `profiling/` measures across a sweep from 1 to 4,194,304
documents with fixed settings (CUDA events, cache flush, 10 warm-up and 50
timed calls). It reports median and interquartile range, and checks outputs
against a reference at every cell. Ours has the stub transport for it
already (`scripts/benchmark-cli.ts`, `scripts/benchmark-fetch-stub.ts`). In
U16, provider time dominated a search (question embedding median 756 ms, p95
2.5 s; rerank about 340 ms; judge about 700 ms). A scaling profile will
mostly show where local work starts to matter.

### Design

`scripts/benchmark.ts --sweep`: synthetic notes at 100, 300, 1,000, 3,000,
10,000 and 30,000 passages (with items, 4096 dimensions). The providers are
emulated at fixed latencies, as in U16. For each size:

- `prepare` with all vectors present (no-change) and with 10% changed notes;
- `status` and `search`, cold and warm, with the derived cache off and on;
- peak RSS.

Report median and interquartile range over at least 10 runs on the machine
used in `docs/how-it-works.md`, and check that every `search` output is equal
across runs (after zeroing `index.buildMs`). Publish a table and a chart in
`docs/how-it-works.md`, and replace the README's "about 500 notes" with the
measured size at which cold uncached search passes 1 s of local work.

### Effort

S.

---

## N6. A lower-trust session source next to the agent's notes

### Problem

Agents write notes through harness tools and decide what to keep. A fact that
seems unimportant when the agent writes is lost, even if a later question
needs it. Memorilla's main result is the opposite design: keep the raw
history and select at read time. In its example, a breakfast answer draws on a
family history of diabetes mentioned once in 107 conversations.

### Evidence

- **Extraction loses information.** LongMemEval
  ([arXiv 2410.10813](https://arxiv.org/abs/2410.10813)) finds that storing
  extracted summaries or facts instead of raw text "negatively impacts QA
  performance due to information loss", except for multi-session reasoning.
  Raw text with extracted facts as extra keys is best (Recall@5
  0.582 → 0.644, QA 0.615 → 0.657). Facts alone as keys lower recall to
  0.530.
- **Extracted memory trails full history.** Mem0
  ([arXiv 2504.19413](https://arxiv.org/abs/2504.19413)) scores 66.88 on
  LOCOMO against 72.90 for full context, while being much faster (p95 1.44 s
  vs 17.1 s).
- **But unfiltered experience hurts agents.** How Memory Management Impacts
  LLM Agents ([arXiv 2505.16067](https://arxiv.org/abs/2505.16067)) finds that
  agents copy retrieved past experience, errors included. Storing every run
  scores far below storing only checked runs (EHRAgent 13.05 vs 38.50,
  AgentDriver 32.32 vs 51.00).
- **Distilled lessons beat raw trajectories.** ReasoningBank
  ([arXiv 2509.25140](https://arxiv.org/abs/2509.25140)), WebArena with
  Gemini-2.5-flash: 48.8 with distilled strategies, 42.1 with raw
  trajectories, 40.5 with no memory. Adding failures helps only the distilled
  form (46.5 → 49.7). Agent Workflow Memory
  ([arXiv 2409.07429](https://arxiv.org/abs/2409.07429)) reports +24.6% and
  +51.1% relative success from reusable workflows.
- **Memory can be poisoned through ordinary use.** MINJA
  ([arXiv 2503.03704](https://arxiv.org/abs/2503.03704)) reports 98.2%
  injection success through queries alone.

The evidence supports a second, lower-trust layer of short structured session
records. It does not support storing raw transcripts, or mixing session
records into the agent's notes.

### Design

The capture belongs to the harness, not to iglo.memory. iglo.memory never
summarizes or writes Markdown (principles 10 and 11 stay). The harness writes
one Markdown file per session into a configured folder. Each file has
frontmatter (date, task, outcome) and short sections: the task, decisions
made, what worked, what failed and why.

iglo.memory changes:

- `sources` entries can carry `"trust": "session"`. Results from them carry
  `trust: "session"`, so the agent can tell them from its notes.
- Search ranks the session source only when the agent's notes abstain or
  return `confidence: "low"`. Notes always come first, and abstention rules
  apply unchanged.
- `gc` and `status` treat the folder like any source. Retention (for example,
  keep 90 days) is the harness's job.

### Decision: not now (2026-12-22)

PRD §3 says the application must not "automatically summarize
conversations" or "automatically decide what should become permanent
knowledge". The roadmap rejects "hooks that capture or summarize sessions".
With capture in the harness, iglo.memory itself still does neither, and
session records are not permanent knowledge. The owner decided not to do this
now. It is not rejected: reconsider it once N1 and N3 have results. The
reasons are that it can surface old mistakes as facts, and that capturing
sessions in the harness is separate work.

### Measurement and gates

Before building the source type, run N1 on N3's implicit and two-part slices
with a session folder from real harness sessions, in four arms: notes only,
notes plus sessions under the fallback rule, sessions only, and full context.
Ship only if:

- answer accuracy rises on the implicit or two-part slice, with the interval
  above zero;
- no slice of the frozen sets loses accuracy;
- unsupported questions gain no answers.

The last gate matters most: session records are exactly the near-miss text
that abstention was calibrated against.

### Effort

M in iglo.memory. Capture in the harness is separate work.

---

## N7. A usage signal so agents can prune and merge their notes

### Problem

Agents add notes and rarely remove them. Nothing tells them which notes never
answer anything, which ones always come back together (merge candidates), or
which ones come back but are never opened. Memorilla's RL variant learns
memory from reward alone: a frozen agent on TextWorld goes from 0.186 to
0.242 average success, while an untrained module scores 0.153. We do not
train models, but the same idea applies: use the outcome as a free label for
memory quality.

### Evidence

- **Utility-based pruning helps, if it is conservative.** How Memory
  Management Impacts LLM Agents
  ([arXiv 2505.16067](https://arxiv.org/abs/2505.16067)) deletes a record
  after 3–5 retrievals with low average usefulness: EHRAgent +8.8% with 23%
  less memory, CIC-IoT +4.9%, AgentDriver +1.6%, RegAgent −1.6%. Adding an
  age and frequency rule cuts memory by 70–79% but turns two of four agents
  negative (−2.0%, −6.2%).
- **Use refreshes value.** Generative Agents
  ([arXiv 2304.03442](https://arxiv.org/abs/2304.03442)) ranks memories by
  recency, importance and relevance, where recency decays since last
  retrieval. MemoryBank ([arXiv 2305.10250](https://arxiv.org/abs/2305.10250))
  forgets along an Ebbinghaus curve.
- **Returned is not used.** The usable signals we have are stronger than
  "returned": the agent calls `get` on a passage, or the judge quotes it.

The evidence supports suggestions for the agent, not automatic deletion.

### Design

- `search` and `get` add one small record per call to the local cache folder,
  outside every repository: the repository identity, passage IDs returned,
  their ranks, judge-quoted IDs, and IDs fetched with `get`. No question text.
  Each record is its own file written with `atomicWrite`, so no lock is
  needed and concurrent searches are safe. `IGLO_MEMORY_CACHE=off` turns it
  off.
- `status --usage` aggregates them per note:
  - _never returned_ in at least N searches of the repository;
  - _returned, never opened or quoted_ after at least 5 returns;
  - _co-returned_: pairs of notes returned together in most of their
    appearances (merge candidates).
- Output is a list of candidates with counts. iglo.memory never deletes or
  edits a note. The agent skill explains how to act on the list.

### Decision: approved (2026-12-22)

This gives `search` and `get` a write path. It is outside the repository,
like the derived index cache and the paid-call cache, and stores no question
text. The roadmap rejected caching rerank results partly because it would
persist queries. This design does not. The owner approved it as
specified above: local records outside the repository, no question text, no
automatic deletion of notes, and an off switch.

### Measurement and gates

Usage counts are only useful if agents act on them well. Test with N1: take a
corpus, let an agent prune and merge using `status --usage`, and compare
answer accuracy and correct abstention before and after on N3 and the frozen
sets. Ship if accuracy does not fall and the corpus shrinks. Stop if pruning
removes evidence for any frozen question.

### Effort

S–M.
