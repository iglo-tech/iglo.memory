// U15: fit and cross-validate the search abstention rule offline, from
// docs/evaluation/abstention-calibration.json and the fresh-run results.
// No provider calls. Usage: bun scripts/retrieval-eval/abstention-fit.ts
//
// Fitting objective: unsupported questions that still return results, as a
// fraction of unsupported questions, plus answerable questions that lose all
// results, as a fraction of answerable questions that had results before (top
// rerank score at or above the per-passage cutoff). A question keeps its
// results when it passes the cutoff and the rule.
//
// Grids are integer steps: lift thresholds i/400 for i in -40..80 (-0.1 to 0.2
// by 0.0025); score thresholds i/200 (by 0.005): the top rerank score 60..200
// (0.3 to 1.0), the gap and the score minus the median -20..100 (-0.1 to 0.5),
// the confident score 120..200 (0.6 to 1.0).
//
// Ties: among all thresholds with the minimal objective, take the lower median
// (sorted ascending, index floor((n - 1) / 2)). For the two-threshold rule, take
// the lower median of the tied lift values first, then the lower median of the
// confident scores tied at that lift.
import { join } from 'node:path';
import { pairedBootstrap } from '@/scripts/retrieval-eval/scoring';

type Row = {
  id: string;
  project: string;
  slice: string;
  answerable: boolean;
  capture: 'recorded' | 'live';
  topRerank: number;
  secondRerank: number;
  medianRerank: number;
  topCosine: number;
  topInLexicalAndVectorTop8: boolean;
};
type Rule = { lift: number; confident: number };
type Counts = {
  unsupportedNonempty: number;
  unsupported: number;
  answerableLost: number;
  answerable: number;
  identifiersLost: number;
  lostIds: string[];
};

const repository = join(import.meta.dir, '../..');
const calibration = await Bun.file(
  join(repository, 'docs/evaluation/abstention-calibration.json'),
).json();
const rows: Row[] = calibration.questions;
const cutoff: number = calibration.rule.minimumScore;
const chosen: Rule = {
  lift: calibration.rule.minimumLift,
  confident: calibration.rule.confidentScore,
};
const NEVER = Number.POSITIVE_INFINITY;

const range = (from: number, to: number, divisor: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => (from + i) / divisor);
const LIFTS = range(-40, 80, 400);
const SCORES = range(60, 200, 200);
const MARGINS = range(-20, 100, 200);
const CONFIDENT = range(120, 200, 200);

const lift = (r: Row) => r.topRerank - r.topCosine;
const keeps = (r: Row, rule: Rule) =>
  r.topRerank >= cutoff && (lift(r) >= rule.lift || r.topRerank >= rule.confident);

function count(set: Row[], keep: (r: Row) => boolean): Counts {
  const unsupported = set.filter((r) => !r.answerable);
  const answerable = set.filter((r) => r.answerable && r.topRerank >= cutoff);
  const lost = answerable.filter((r) => !keep(r));
  return {
    unsupportedNonempty: unsupported.filter(keep).length,
    unsupported: unsupported.length,
    answerableLost: lost.length,
    answerable: answerable.length,
    identifiersLost: lost.filter((r) => r.slice === 'identifiers').length,
    lostIds: lost.map((r) => r.id),
  };
}
const objective = (c: Counts) =>
  c.unsupportedNonempty / Math.max(1, c.unsupported) + c.answerableLost / Math.max(1, c.answerable);
const lowerMedian = (values: number[]) => {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
};
function minimal<T>(candidates: T[], score: (candidate: T) => number): T[] {
  const scores = candidates.map(score);
  const best = Math.min(...scores);
  return candidates.filter((_, i) => scores[i]! - best < 1e-12);
}

type Single = { name: string; value: (r: Row) => number; grid: number[] };
const SINGLE: Single[] = [
  { name: 'Best rerank score', value: (r) => r.topRerank, grid: SCORES },
  {
    name: 'Gap between the best two scores',
    value: (r) => r.topRerank - r.secondRerank,
    grid: MARGINS,
  },
  {
    name: 'Best score minus median candidate',
    value: (r) => r.topRerank - r.medianRerank,
    grid: MARGINS,
  },
  { name: 'Lift over best cosine', value: lift, grid: LIFTS },
];
const singleKeep = (f: Single, t: number) => (r: Row) => r.topRerank >= cutoff && f.value(r) >= t;
function fitSingle(f: Single, set: Row[]) {
  return lowerMedian(minimal(f.grid, (t) => objective(count(set, singleKeep(f, t)))));
}
function fitPair(set: Row[]): Rule {
  const pairs = LIFTS.flatMap((l) => CONFIDENT.map((c) => ({ lift: l, confident: c })));
  const tied = minimal(pairs, (rule) => objective(count(set, (r) => keeps(r, rule))));
  const l = lowerMedian(tied.map((rule) => rule.lift));
  return {
    lift: l,
    confident: lowerMedian(tied.filter((rule) => rule.lift === l).map((rule) => rule.confident)),
  };
}

const folds = {
  'leave one project out': (r: Row) => r.project,
  'leave one question set out': (r: Row) => r.id[0]!,
};
function crossValidate(fit: (train: Row[]) => (r: Row) => boolean, group: (r: Row) => string) {
  const total = {
    unsupportedNonempty: 0,
    unsupported: 0,
    answerableLost: 0,
    answerable: 0,
    identifiersLost: 0,
  };
  for (const fold of [...new Set(rows.map(group))].sort()) {
    const keep = fit(rows.filter((r) => group(r) !== fold));
    const c = count(
      rows.filter((r) => group(r) === fold),
      keep,
    );
    for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += c[key];
  }
  return total;
}
const show = (c: Omit<Counts, 'lostIds'>) =>
  `${c.unsupportedNonempty}/${c.unsupported} unsupported nonempty, ${c.answerableLost}/${c.answerable} answerable lost (${c.identifiersLost} identifiers)`;

console.log('Single-threshold features: fitted on all, then cross-validated (refit per fold)');
for (const f of SINGLE) {
  const t = fitSingle(f, rows);
  console.log(`- ${f.name}: fitted ${t}`);
  console.log(`    in-sample: ${show(count(rows, singleKeep(f, t)))}`);
  for (const [name, group] of Object.entries(folds))
    console.log(
      `    ${name}: ${show(crossValidate((train) => singleKeep(f, fitSingle(f, train)), group))}`,
    );
}
const pair = fitPair(rows);
console.log('Lift or confident score: fitted on all, then cross-validated (both refit per fold)');
console.log(`- fitted lift ${pair.lift}, confident ${pair.confident}`);
console.log(`    in-sample: ${show(count(rows, (r) => keeps(r, pair)))}`);
for (const [name, group] of Object.entries(folds))
  console.log(
    `    ${name}: ${show(
      crossValidate((train) => {
        const rule = fitPair(train);
        return (r) => keeps(r, rule);
      }, group),
    )}`,
  );

console.log(`Chosen rule: lift ${chosen.lift}, confident ${chosen.confident}`);
const all = count(rows, (r) => keeps(r, chosen));
console.log(`- all: ${show(all)}; lost ${all.lostIds.join(', ')}`);
for (const set of ['d', 'h', 'f']) {
  const c = count(
    rows.filter((r) => r.id[0] === set),
    (r) => keeps(r, chosen),
  );
  console.log(`- set ${set}: ${show(c)}; lost ${c.lostIds.join(', ') || 'none'}`);
}
console.log(`- before the rule: ${show(count(rows, (r) => r.topRerank >= cutoff))}`);
const unsupportedMax = Math.max(...rows.filter((r) => !r.answerable).map((r) => r.topRerank));
console.log(`- highest unsupported top rerank score: ${unsupportedMax}`);
const emptying = SCORES.find(
  (t) => count(rows, singleKeep(SINGLE[0]!, t)).unsupportedNonempty === 0,
)!;
console.log(
  `- smallest grid score cutoff that empties every unsupported question: ${emptying}: ${show(count(rows, singleKeep(SINGLE[0]!, emptying)))}`,
);
console.log(
  `- lift 0.08 alone: ${show(count(rows, (r) => keeps(r, { lift: 0.08, confident: NEVER })))}`,
);
const nonempty = rows.filter((r) => r.topRerank >= cutoff);
const agree = (answerable: boolean) => {
  const set = nonempty.filter((r) => r.answerable === answerable);
  return `${set.filter((r) => r.topInLexicalAndVectorTop8).length}/${set.length}`;
};
console.log(
  `- best passage in both original top-eight lists: unsupported ${agree(false)}, answerable ${agree(true)}`,
);

// Fresh evaluation re-scored: an abstained answerable question whose recorded
// search succeeded scores zero; recorded failures keep their recorded zero.
const results = await Bun.file(
  join(repository, 'docs/evaluation/retrieval-v2-fresh-run/results.json'),
).json();
type Query = {
  id: string;
  slice: string;
  answerable: boolean;
  metrics: Record<string, number | null>;
};
const byId = (cohort: string) =>
  new Map<string, Query>(results.cohorts[cohort].summary.queries.map((q: Query) => [q.id, q]));
const proposal = byId('proposal');
const baseline = byId('baseline');
const fresh = new Map(rows.filter((r) => r.id.startsWith('f')).map((r) => [r.id, r]));
const answerable = [...proposal.values()].filter((q) => q.answerable);
const withRule = (q: Query, metric: string) => {
  const r = fresh.get(q.id)!;
  return r.capture === 'recorded' && !keeps(r, chosen) ? 0 : (q.metrics[metric] ?? 0);
};
console.log('Fresh evaluation, re-scored with the chosen rule (paired bootstrap, seed 20260905)');
for (const metric of ['useful8', 'ndcg8']) {
  const pair = (value: (q: Query) => number) =>
    pairedBootstrap(answerable.map((q) => [baseline.get(q.id)!.metrics[metric] ?? 0, value(q)]));
  const before = pair((q) => q.metrics[metric] ?? 0);
  const after = pair((q) => withRule(q, metric));
  const fmt = (b: typeof before) =>
    `${b.meanDelta.toFixed(3)} (${b.interval95[0]!.toFixed(3)} to ${b.interval95[1]!.toFixed(3)})`;
  console.log(`- ${metric} vs baseline: recorded ${fmt(before)}, with the rule ${fmt(after)}`);
}
const identifiers = answerable.filter((q) => q.slice === 'identifiers');
const mean = (value: (q: Query) => number) =>
  (identifiers.reduce((sum, q) => sum + value(q), 0) / identifiers.length).toFixed(3);
console.log(
  `- identifier useful@8: with the rule ${mean((q) => withRule(q, 'useful8'))}, baseline ${mean((q) => baseline.get(q.id)!.metrics.useful8 ?? 0)}`,
);
const freshUnsupported = [...fresh.values()].filter((r) => !r.answerable);
console.log(
  `- unsupported nonempty: ${freshUnsupported.filter((r) => keeps(r, chosen)).length}/${freshUnsupported.length}`,
);
