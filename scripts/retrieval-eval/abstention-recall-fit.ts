// Recall-first recalibration of the search abstention rule (after U15).
// Offline, no provider calls: reads docs/evaluation/abstention-calibration.json
// (development sets d, h, f), docs/evaluation/abstention-recall.json (g set and
// the synthetic Polish notes in two layouts), and the recorded fresh and third
// held-out results. Usage: bun scripts/retrieval-eval/abstention-recall-fit.ts
//
// Fit: the confident score stays at 0.85 (above every unsupported score seen,
// highest 0.810). The lift threshold is fitted on d, h, f and both notes
// layouts; g is only checked. Objective: w × (answerable questions that lose all
// results / answerable questions above the cutoff) + (unsupported questions
// that return results / unsupported questions). w > 1 prices a lost answer
// above a weak extra result. Grid: lift i/400 for i in -40..80; ties take the
// lower median, as in abstention-fit.ts.
import { join } from 'node:path';
import { pairedBootstrap } from '@/scripts/retrieval-eval/scoring';
import type { RecallRow } from '@/scripts/retrieval-eval/abstention-recall-data';

type Row = {
  set: string;
  id: string;
  answerable: boolean;
  topRerank: number;
  topCosine: number;
  recall?: RecallRow;
};
type Rule = { lift: number; confident: number };

const repository = join(import.meta.dir, '../..');
const read = (path: string) => Bun.file(join(repository, path)).json();
const calibration = await read('docs/evaluation/abstention-calibration.json');
const recall = await read('docs/evaluation/abstention-recall.json');
const CUTOFF: number = calibration.rule.minimumScore;
const OLD: Rule = { lift: 0.07, confident: 0.85 };
const CONFIDENT = 0.85;

const rows: Row[] = [
  ...calibration.questions.map((q: Row & { id: string }) => ({
    set: q.id[0]!,
    id: q.id,
    answerable: q.answerable,
    topRerank: q.topRerank,
    topCosine: q.topCosine,
  })),
  ...recall.questions.map((q: RecallRow) => ({
    set: q.set,
    id: q.id,
    answerable: q.answerable,
    topRerank: q.topRerank,
    topCosine: q.topCosine,
    recall: q,
  })),
];
const SETS = ['d', 'h', 'f', 'g', 'notes', 'notes-flat'];
const TRAIN = new Set(['d', 'h', 'f', 'notes', 'notes-flat']);
const inSets = (sets: Iterable<string>) => {
  const wanted = new Set(sets);
  return rows.filter((r) => wanted.has(r.set));
};

const lift = (r: Row) => r.topRerank - r.topCosine;
const keeps = (r: Row, rule: Rule) =>
  r.topRerank >= CUTOFF && (r.topRerank >= rule.confident || lift(r) >= rule.lift);
const confidence = (r: Row, rule: Rule) =>
  r.topRerank >= rule.confident || lift(r) >= OLD.lift ? 'high' : 'low';

function count(set: Row[], rule: Rule) {
  const answerable = set.filter((r) => r.answerable);
  const unsupported = set.filter((r) => !r.answerable);
  const empty = answerable.filter((r) => !keeps(r, rule));
  return {
    answerable: answerable.length,
    aboveCutoff: answerable.filter((r) => r.topRerank >= CUTOFF).length,
    empty: empty.length,
    lost: empty.filter((r) => r.topRerank >= CUTOFF).length,
    emptyIds: empty.map((r) => r.id),
    unsupported: unsupported.length,
    nonempty: unsupported.filter((r) => keeps(r, rule)).map((r) => r.id),
  };
}
const objective = (set: Row[], rule: Rule, w: number) => {
  const c = count(set, rule);
  return (w * c.lost) / Math.max(1, c.aboveCutoff) + c.nonempty.length / Math.max(1, c.unsupported);
};
const LIFTS = Array.from({ length: 121 }, (_, i) => (i - 40) / 400);
function fit(set: Row[], w: number) {
  const scores = LIFTS.map((l) => objective(set, { lift: l, confident: CONFIDENT }, w));
  const best = Math.min(...scores);
  const tied = LIFTS.filter((_, i) => scores[i]! - best < 1e-12);
  return tied[Math.floor((tied.length - 1) / 2)]!;
}
const show = (c: ReturnType<typeof count>) =>
  `answerable empty ${c.empty}/${c.answerable}, unsupported nonempty ${c.nonempty.length}/${c.unsupported}`;

const train = rows.filter((r) => TRAIN.has(r.set));
console.log('Lift threshold fitted on d, h, f, notes, notes-flat (confident score 0.85)');
for (const w of [1, 1.5, 2, 3, 5, 8, 10]) console.log(`- w ${w}: lift ${fit(train, w)}`);
const W = 2;
const chosen: Rule = { lift: fit(train, W), confident: CONFIDENT };
console.log(`Chosen (w ${W}): lift ${chosen.lift}, confident ${chosen.confident}`);
console.log('Leave one group out (refit on the rest, w 2)');
for (const group of [['d'], ['h'], ['f'], ['notes', 'notes-flat']]) {
  const rest = train.filter((r) => !group.includes(r.set));
  const l = fit(rest, W);
  console.log(
    `- out ${group.join('+')}: lift ${l}; ${show(count(inSets(group), { lift: l, confident: CONFIDENT }))}`,
  );
}

console.log('Before (lift 0.07) and after, per set');
for (const set of SETS) {
  const before = count(inSets([set]), OLD);
  const after = count(inSets([set]), chosen);
  console.log(`- ${set}: before ${show(before)}; after ${show(after)}`);
  console.log(
    `    empty before ${before.emptyIds.join(', ') || 'none'}; after ${after.emptyIds.join(', ') || 'none'}; nonempty after ${after.nonempty.join(', ') || 'none'}`,
  );
}
console.log('Sensitivity: answerable empty / unsupported nonempty');
for (const l of [0.07, 0.05, 0.025, 0, -0.03, -0.05]) {
  const cells = SETS.map((set) => {
    const c = count(inSets([set]), { lift: l, confident: CONFIDENT });
    return `${set} ${c.empty}/${c.answerable} ${c.nonempty.length}/${c.unsupported}`;
  });
  console.log(`- lift ${l}: ${cells.join('; ')}`);
}
console.log('Confidence of kept questions under the chosen rule (answerable / unsupported)');
for (const level of ['high', 'low']) {
  const kept = rows.filter((r) => keeps(r, chosen) && confidence(r, chosen) === level);
  const cells = SETS.map((set) => {
    const s = kept.filter((r) => r.set === set);
    return `${set} ${s.filter((r) => r.answerable).length}/${s.filter((r) => !r.answerable).length}`;
  });
  const all = `all ${kept.filter((r) => r.answerable).length}/${kept.filter((r) => !r.answerable).length}`;
  console.log(`- ${level}: ${cells.join('; ')}; ${all}`);
}

// Quality from the recorded top eight: grades credit each evidence unit once
// (unit novelty, as scoring.ts); an excerpt with no unit takes its reviewed
// grade, or 0 when it was never reviewed (a lower bound).
function quality(r: RecallRow, rule: Rule) {
  const row = rows.find((x) => x.set === r.set && x.id === r.id)!;
  const shown = keeps(row, rule) ? r.top8.filter((c) => c.rerank >= CUTOFF) : [];
  const seen = new Set<string>();
  const grades = shown.map((c) => {
    const fresh = c.units.filter((u) => !seen.has(u));
    for (const u of c.units) if (r.unitGrades[u]! > 0) seen.add(u);
    return c.units.length
      ? Math.max(0, ...fresh.map((u) => r.unitGrades[u]!))
      : (c.reviewedGrade ?? 0);
  });
  const dcg = (g: number[]) =>
    g.slice(0, 8).reduce((sum, grade, i) => sum + (grade === 2 ? 3 : grade) / Math.log2(i + 2), 0);
  const ideal = dcg(Object.values(r.unitGrades).sort((a, b) => b - a));
  return {
    useful1: Number(grades[0] === 2),
    useful8: Number(grades.includes(2)),
    ndcg8: ideal ? dcg(grades) / ideal : 0,
  };
}
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const fmt = (b: ReturnType<typeof pairedBootstrap>) =>
  `${b.meanDelta >= 0 ? '+' : ''}${b.meanDelta.toFixed(3)} (${b.interval95[0]!.toFixed(3)} to ${b.interval95[1]!.toFixed(3)})`;

type Recorded = { id: string; answerable: boolean; metrics: Record<string, number | null> };
async function cohorts(path: string) {
  const results = await read(path);
  const map = (cohort: string) =>
    new Map<string, Recorded>(
      results.cohorts[cohort].summary.queries.map((q: Recorded) => [q.id, q]),
    );
  return { proposal: map('proposal'), baseline: map('baseline') };
}

// f: the fresh run had no abstention, so every recorded search is the
// unabstained result; a rule that empties a question scores it zero.
console.log('Fresh set f (recorded metrics; delta against the recorded baseline)');
{
  const { proposal, baseline } = await cohorts(
    'docs/evaluation/retrieval-v2-fresh-run/results.json',
  );
  const f = new Map(inSets(['f']).map((r) => [r.id, r]));
  const recorded = new Map(
    calibration.questions.map((q: { id: string; capture: string }) => [q.id, q.capture]),
  );
  const answerable = [...proposal.values()].filter((q) => q.answerable);
  const value = (q: Recorded, metric: string, rule: Rule) =>
    recorded.get(q.id) === 'recorded' && !keeps(f.get(q.id)!, rule) ? 0 : (q.metrics[metric] ?? 0);
  for (const metric of ['useful8', 'ndcg8']) {
    const pairs = (rule: Rule) =>
      pairedBootstrap(
        answerable.map((q) => [baseline.get(q.id)!.metrics[metric] ?? 0, value(q, metric, rule)]),
      );
    const mean8 = (rule: Rule) => mean(answerable.map((q) => value(q, metric, rule))).toFixed(3);
    console.log(
      `- ${metric}: before ${mean8(OLD)}, delta ${fmt(pairs(OLD))}; after ${mean8(chosen)}, delta ${fmt(pairs(chosen))}`,
    );
  }
}

// g: the run used the old rule. Questions it answered keep their reviewed
// metrics; questions only the new rule answers are scored from the capture.
console.log('Third held-out set g (delta against the recorded baseline)');
{
  const { proposal, baseline } = await cohorts(
    'docs/evaluation/retrieval-v2-heldout3-run/results.json',
  );
  const answerable = [...proposal.values()].filter((q) => q.answerable);
  const g = new Map(
    recall.questions.filter((r: RecallRow) => r.set === 'g').map((r: RecallRow) => [r.id, r]),
  );
  const value = (q: Recorded, metric: 'useful8' | 'ndcg8', rule: Rule) => {
    const r = g.get(q.id) as RecallRow;
    const row = rows.find((x) => x.set === 'g' && x.id === q.id)!;
    if (keeps(row, OLD)) return q.metrics[metric] ?? 0;
    return quality(r, rule)[metric];
  };
  for (const metric of ['useful8', 'ndcg8'] as const) {
    const pairs = (rule: Rule) =>
      pairedBootstrap(
        answerable.map((q) => [baseline.get(q.id)!.metrics[metric] ?? 0, value(q, metric, rule)]),
      );
    const mean8 = (rule: Rule) => mean(answerable.map((q) => value(q, metric, rule))).toFixed(3);
    console.log(
      `- ${metric}: before ${mean8(OLD)}, delta ${fmt(pairs(OLD))}; after ${mean8(chosen)}, delta ${fmt(pairs(chosen))}`,
    );
  }
  for (const r of [...g.values()] as RecallRow[]) {
    const row = rows.find((x) => x.set === 'g' && x.id === r.id)!;
    if (keeps(row, chosen) && !keeps(row, OLD))
      console.log(
        `    ${r.id} now answered (${confidence(row, chosen)}): ${JSON.stringify(quality(r, chosen))}`,
      );
  }
}

console.log('Synthetic notes (answerable questions; useful = a shown passage holds the evidence)');
for (const set of ['notes', 'notes-flat']) {
  const answerable = recall.questions.filter((r: RecallRow) => r.set === set && r.answerable);
  const m = (rule: Rule, metric: 'useful1' | 'useful8' | 'ndcg8') =>
    mean(answerable.map((r: RecallRow) => quality(r, rule)[metric])).toFixed(3);
  console.log(
    `- ${set}: useful@1 ${m(OLD, 'useful1')} → ${m(chosen, 'useful1')}, useful@8 ${m(OLD, 'useful8')} → ${m(chosen, 'useful8')}, nDCG@8 ${m(OLD, 'ndcg8')} → ${m(chosen, 'ndcg8')}`,
  );
}

console.log('Dog-food analogues');
for (const set of ['notes', 'notes-flat'])
  for (const id of ['p01', 'p02']) {
    const r = rows.find((x) => x.set === set && x.id === id)!;
    const state = (rule: Rule) =>
      keeps(r, rule) ? `found (${confidence(r, rule)})` : 'no_relevant_passages';
    console.log(
      `- ${set} ${id} rerank ${r.topRerank} lift ${lift(r).toFixed(3)}: before ${state(OLD)}, after ${state(chosen)}`,
    );
  }
