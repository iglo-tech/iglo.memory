/**
 * Fits the score cutoff and abstention rule for one reranker from captures
 * (abstention-capture.ts output; no provider calls). A reranker's scores have
 * their own scale, so each reranker needs its own rule.
 *
 * Usage:
 *   bun scripts/retrieval-eval/variant-fit.ts OUT_RULE.json SET=CAPTURES.json[@QUESTIONS.jsonl]...
 *
 * Sets as in variant-report.ts: `g` (labels from the held-out-3 file), `notes`
 * and `notes-flat` (docs/evaluation/dogfood-pl), or `NAME=CAPTURES@QUESTIONS`.
 *
 * A question keeps its results when its best rerank score is at least the
 * cutoff, and either at least the confident score or at least the lift above
 * the best cosine of the original question (the open lift for an open
 * question, src/question.ts). Objective, as in abstention-recall-fit.ts, over
 * all sets pooled: w × (answerable questions left empty / answerable questions)
 * + (unsupported questions with results / unsupported questions), w = 2. Grids
 * span the observed scores. The confident score is not fitted: as in the
 * shipped rule it is the next 0.01 above every unsupported question's best
 * score. Ties take the lower median in (lift, open lift, cutoff) order. `strongLift` (the confidence flag) keeps its
 * distance above the lift from the shipped rule.
 *
 * `topicScore` is not fitted either. The rule copies the shipped value, which
 * was chosen for mongodb/rerank-2.5 on few open and permission questions, and
 * the fit applies it as is. The output lists it under `unfitted`, and the fit
 * prints a warning: for another reranker, check its open and permission
 * questions by hand or remove the field (they then need the lifts alone).
 *
 * It prints the fit, the in-sample counts per set and a leave-one-set-out
 * check: the rule refitted without a set, applied to that set.
 */
import { join } from 'node:path';
import { passageCandidates, type Capture } from '@/scripts/retrieval-eval/abstention-capture';
import type { Rule } from '@/scripts/retrieval-eval/variant-report';
import { questionKind, type QuestionKind } from '@/src/question';
import { ABSTENTION } from '@/src/search';

type Row = {
  set: string;
  id: string;
  answerable: boolean;
  kind: QuestionKind;
  top: number;
  cos: number;
};
type Params = { cutoff: number; lift: number; open: number; confident: number };

const repository = join(import.meta.dir, '../..');
const W = 2;

async function labels(name: string, questionsPath?: string): Promise<Map<string, boolean>> {
  if (name === 'g') {
    const file = join(repository, 'docs/evaluation/retrieval-v2-heldout3-labels.json');
    const questions: { id: string; answerable: boolean }[] = (await Bun.file(file).json())
      .questions;
    return new Map(questions.map((q) => [q.id, q.answerable]));
  }
  const path =
    name === 'notes' || name === 'notes-flat'
      ? join(repository, 'docs/evaluation/dogfood-pl/questions.jsonl')
      : questionsPath!;
  return new Map(
    (await Bun.file(path).text())
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line))
      .map((q: { id: string; answerable: boolean }) => [q.id, q.answerable]),
  );
}

// The topic score is the shipped one, not fitted (see the header).
const keeps = (r: Row, p: Params) =>
  r.top >= p.cutoff &&
  (r.top >= p.confident ||
    (r.kind !== 'specific' && r.top >= ABSTENTION.topicScore!) ||
    r.top - r.cos >= (r.kind === 'open' ? p.open : p.lift));

export function counts(rows: Row[], p: Params) {
  const answerable = rows.filter((r) => r.answerable);
  const unsupported = rows.filter((r) => !r.answerable);
  return {
    answerableEmpty: answerable.filter((r) => !keeps(r, p)).map((r) => r.id),
    answerable: answerable.length,
    unsupportedNonempty: unsupported.filter((r) => keeps(r, p)).map((r) => r.id),
    unsupported: unsupported.length,
  };
}
function objective(rows: Row[], p: Params) {
  let answerable = 0,
    empty = 0,
    unsupported = 0,
    nonempty = 0;
  for (const r of rows) {
    const kept = keeps(r, p);
    if (r.answerable) {
      answerable++;
      if (!kept) empty++;
    } else {
      unsupported++;
      if (kept) nonempty++;
    }
  }
  return (W * empty) / Math.max(1, answerable) + nonempty / Math.max(1, unsupported);
}
const steps = (low: number, high: number, n: number) =>
  Array.from({ length: n + 1 }, (_, i) => Math.round((low + ((high - low) * i) / n) * 1e4) / 1e4);

export function fit(rows: Row[]): Params {
  const tops = rows.map((r) => r.top);
  const lifts = rows.map((r) => r.top - r.cos);
  const cutoffs = steps(Math.min(...tops), Math.max(...tops), 40);
  const liftGrid = steps(Math.min(...lifts), Math.max(...lifts), 60);
  // As the shipped rule: the confident score sits just above every
  // unsupported question's best score (fitting it freely overfits).
  const unsupportedTop = Math.max(...rows.filter((r) => !r.answerable).map((r) => r.top));
  const confidents = [Math.ceil((unsupportedTop + 1e-6) * 100) / 100];
  let best = Infinity;
  let tied: Params[] = [];
  for (const lift of liftGrid)
    for (const open of liftGrid) {
      if (open > lift) continue;
      for (const cutoff of cutoffs)
        for (const confident of confidents) {
          const p = { cutoff, lift, open, confident };
          const value = objective(rows, p);
          if (value < best - 1e-12) {
            best = value;
            tied = [p];
          } else if (Math.abs(value - best) <= 1e-12) tied.push(p);
        }
    }
  return tied[Math.floor((tied.length - 1) / 2)]!;
}

export const toRule = (p: Params): Rule => ({
  minimumScore: p.cutoff,
  abstention: {
    minimumLift: p.lift,
    openLift: p.open,
    topicScore: ABSTENTION.topicScore,
    strongLift: p.lift + (ABSTENTION.strongLift - ABSTENTION.minimumLift),
    confidentScore: p.confident === Infinity ? 2 : p.confident,
  },
  unfitted: ['abstention.topicScore'],
});

if (import.meta.main) {
  const [out, ...pairs] = Bun.argv.slice(2);
  if (!out || !pairs.length) {
    process.stderr.write('Usage: see the header of variant-fit.ts\n');
    process.exit(1);
  }
  const rows: Row[] = [];
  for (const pair of pairs) {
    const [name, spec] = pair.split('=', 2) as [string, string];
    const [capturesPath, questionsPath] = spec.split('@');
    const answerable = await labels(name, questionsPath);
    const captures: Capture[] = (await Bun.file(capturesPath!).json()).captures;
    for (const c of captures) {
      if (c.failed) throw new Error(`${name} ${c.id}: a capture failed; capture again`);
      rows.push({
        set: name,
        id: c.id,
        answerable: answerable.get(c.id)!,
        kind: questionKind(c.query),
        top: passageCandidates(c)[0]?.rerank ?? 0,
        cos: c.topCosine,
      });
    }
  }
  const sets = [...new Set(rows.map((r) => r.set))];
  const params = fit(rows);
  const show = (subset: Row[], p: Params) => {
    const c = counts(subset, p);
    return `answerable empty ${c.answerableEmpty.length}/${c.answerable}, unsupported nonempty ${c.unsupportedNonempty.length}/${c.unsupported}`;
  };
  console.log(`Fit on ${sets.join(', ')} (w ${W}): ${JSON.stringify(params)}`);
  console.log(
    `Not fitted: topicScore ${ABSTENTION.topicScore} is the shipped value for ` +
      'mongodb/rerank-2.5; check it for another reranker (docs/model-replacement.md).',
  );
  for (const set of sets)
    console.log(
      `- ${set} in sample: ${show(
        rows.filter((r) => r.set === set),
        params,
      )}`,
    );
  for (const set of sets) {
    const held = fit(rows.filter((r) => r.set !== set));
    console.log(
      `- ${set} left out: ${show(
        rows.filter((r) => r.set === set),
        held,
      )} (refit ${JSON.stringify(held)})`,
    );
  }
  await Bun.write(out, JSON.stringify(toRule(params), null, 1) + '\n');
}
