// Open-question lift threshold for search abstention (after the recall-first
// recalibration). Offline, no provider calls: the recorded scores in
// docs/evaluation/abstention-calibration.json (d, h, f) and
// docs/evaluation/abstention-recall.json (g, notes, notes-flat). The d and h
// question texts come from the restored benchmark bundle:
//   bun scripts/retrieval-eval/restore-publication.ts
//   bun scripts/retrieval-eval/abstention-open-fit.ts
//
// src/question.ts marks open questions (how does X look, how do I, why). Only
// they get the open threshold; every other question keeps minimumLift 0.025.
// Objective and grid follow abstention-recall-fit.ts: w × (answerable questions
// above the cutoff that lose all results / answerable questions above the
// cutoff) + (unsupported questions with results / unsupported questions),
// fitted on d, h, f, notes and notes-flat; g is only checked. Grid: i/400 for i
// in -80..40; ties take the lower median.
import { join } from 'node:path';
import { isOpenQuestion } from '@/src/question';
import { ABSTENTION } from '@/src/search';
import type { RecallRow } from '@/scripts/retrieval-eval/abstention-recall-data';

type Row = {
  set: string;
  id: string;
  query: string;
  answerable: boolean;
  open: boolean;
  topRerank: number;
  topCosine: number;
  recall?: RecallRow;
};

const repository = join(import.meta.dir, '../..');
const read = (path: string) => Bun.file(join(repository, path)).json();
const bundle = Bun.file(join(repository, '.cache/retrieval-v2-benchmark/labels.json'));
if (!(await bundle.exists())) {
  process.stderr.write('Run bun scripts/retrieval-eval/restore-publication.ts first.\n');
  process.exit(1);
}
const texts = new Map<string, string>();
for (const source of [
  await bundle.json(),
  await read('docs/evaluation/retrieval-v2-fresh-labels.json'),
])
  for (const q of source.questions as { id: string; question: string }[])
    texts.set(q.id, q.question);
const calibration = await read('docs/evaluation/abstention-calibration.json');
const recall = await read('docs/evaluation/abstention-recall.json');
const CUTOFF: number = calibration.rule.minimumScore;
const BASE = ABSTENTION.minimumLift;
const CONFIDENT = ABSTENTION.confidentScore;

const rows: Row[] = [
  ...calibration.questions.map(
    (q: { id: string; answerable: boolean; topRerank: number; topCosine: number }) => ({
      set: q.id[0]!,
      id: q.id,
      query: texts.get(q.id)!,
      answerable: q.answerable,
      open: isOpenQuestion(texts.get(q.id)!),
      topRerank: q.topRerank,
      topCosine: q.topCosine,
    }),
  ),
  ...recall.questions.map((q: RecallRow) => ({
    set: q.set,
    id: q.id,
    query: q.query,
    answerable: q.answerable,
    open: isOpenQuestion(q.query),
    topRerank: q.topRerank,
    topCosine: q.topCosine,
    recall: q,
  })),
];
const SETS = ['d', 'h', 'f', 'g', 'notes', 'notes-flat'];
const TRAIN = new Set(['d', 'h', 'f', 'notes', 'notes-flat']);
const inSet = (set: string) => rows.filter((r) => r.set === set);

/** `open` is the open-question threshold; null applies the base lift to every question. */
const keeps = (r: Row, open: number | null) =>
  r.topRerank >= CUTOFF &&
  (r.topRerank >= CONFIDENT ||
    r.topRerank - r.topCosine >= (r.open && open !== null ? open : BASE));

function count(set: Row[], open: number | null) {
  const answerable = set.filter((r) => r.answerable);
  const unsupported = set.filter((r) => !r.answerable);
  const empty = answerable.filter((r) => !keeps(r, open));
  return {
    answerable: answerable.length,
    aboveCutoff: answerable.filter((r) => r.topRerank >= CUTOFF).length,
    lost: empty.filter((r) => r.topRerank >= CUTOFF).length,
    emptyIds: empty.map((r) => r.id),
    unsupported: unsupported.length,
    nonempty: unsupported.filter((r) => keeps(r, open)).map((r) => r.id),
  };
}
const objective = (set: Row[], open: number, w: number) => {
  const c = count(set, open);
  return (w * c.lost) / Math.max(1, c.aboveCutoff) + c.nonempty.length / Math.max(1, c.unsupported);
};
const GRID = Array.from({ length: 121 }, (_, i) => (i - 80) / 400);
function fit(set: Row[], w: number) {
  const scores = GRID.map((l) => objective(set, l, w));
  const best = Math.min(...scores);
  const tied = GRID.filter((_, i) => scores[i]! - best < 1e-12);
  return { lift: tied[Math.floor((tied.length - 1) / 2)]!, low: tied[0]!, high: tied.at(-1)! };
}
const show = (c: ReturnType<typeof count>) =>
  `answerable empty ${c.emptyIds.length}/${c.answerable}, unsupported nonempty ${c.nonempty.length}/${c.unsupported}`;

console.log('Open questions per set (answerable / unsupported)');
for (const set of SETS) {
  const s = inSet(set).filter((r) => r.open);
  console.log(
    `- ${set}: ${s.filter((r) => r.answerable).length}/${s.filter((r) => !r.answerable).length}`,
  );
}
const train = rows.filter((r) => TRAIN.has(r.set));
console.log(
  `Open lift fitted on d, h, f, notes, notes-flat (base lift ${BASE}, confident ${CONFIDENT})`,
);
for (const w of [1, 1.5, 2, 3, 5, 8, 10]) {
  const f = fit(train, w);
  console.log(`- w ${w}: open lift ${f.lift} (optimal ${f.low} to ${f.high})`);
}
const W = 2;
const chosen = fit(train, W).lift;
console.log(`Chosen (w ${W}): open lift ${chosen}; shipped ${ABSTENTION.openLift}`);
console.log('Leave one group out (refit on the rest, w 2)');
for (const group of [['d'], ['h'], ['f'], ['notes', 'notes-flat']]) {
  const l = fit(
    train.filter((r) => !group.includes(r.set)),
    W,
  ).lift;
  const held = rows.filter((r) => group.includes(r.set));
  console.log(`- out ${group.join('+')}: open lift ${l}; ${show(count(held, l))}`);
}
console.log('Before (one lift for all) and after, per set');
for (const set of SETS) {
  const before = count(inSet(set), null);
  const after = count(inSet(set), chosen);
  console.log(`- ${set}: before ${show(before)}; after ${show(after)}`);
  console.log(
    `    empty before ${before.emptyIds.join(', ') || 'none'}; after ${after.emptyIds.join(', ') || 'none'}; nonempty after ${after.nonempty.join(', ') || 'none'}`,
  );
}
console.log('Sensitivity: answerable empty / unsupported nonempty');
for (const l of [0.025, -0.05, -0.07, -0.0875, -0.1, -0.15]) {
  const cells = SETS.map((set) => {
    const c = count(inSet(set), l);
    return `${set} ${c.emptyIds.length}/${c.answerable} ${c.nonempty.length}/${c.unsupported}`;
  });
  console.log(`- open lift ${l}: ${cells.join('; ')}`);
}

// Ranking is unchanged; only questions that were empty can gain results. Their
// quality comes from the recorded top eight (unit novelty, as scoring.ts).
function quality(r: RecallRow, shown: boolean) {
  const seen = new Set<string>();
  const grades = (shown ? r.top8.filter((c) => c.rerank >= CUTOFF) : []).map((c) => {
    const fresh = c.units.filter((u) => !seen.has(u));
    for (const u of c.units) if (r.unitGrades[u]! > 0) seen.add(u);
    return c.units.length
      ? Math.max(0, ...fresh.map((u) => r.unitGrades[u]!))
      : (c.reviewedGrade ?? 0);
  });
  const dcg = (g: number[]) =>
    g.slice(0, 8).reduce((sum, grade, i) => sum + (grade === 2 ? 3 : grade) / Math.log2(i + 2), 0);
  const ideal = dcg(Object.values(r.unitGrades).sort((a, b) => b - a));
  return { useful8: Number(grades.includes(2)), ndcg8: ideal ? dcg(grades) / ideal : 0 };
}
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
console.log('Answerable questions whose result changes (all others keep their recorded metrics)');
for (const set of SETS) {
  const changed = inSet(set).filter((r) => r.answerable && keeps(r, chosen) !== keeps(r, null));
  console.log(`- ${set}: ${changed.map((r) => r.id).join(', ') || 'none'}`);
}
console.log('Synthetic notes (useful = a shown passage holds the evidence)');
for (const set of ['notes', 'notes-flat']) {
  const answerable = inSet(set).filter((r) => r.answerable);
  const m = (open: number | null, metric: 'useful8' | 'ndcg8') =>
    mean(answerable.map((r) => quality(r.recall!, keeps(r, open))[metric])).toFixed(3);
  console.log(
    `- ${set}: useful@8 ${m(null, 'useful8')} → ${m(chosen, 'useful8')}, nDCG@8 ${m(null, 'ndcg8')} → ${m(chosen, 'ndcg8')}`,
  );
}
