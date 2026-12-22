/**
 * Compares the answer scorer with the labels of two people
 * (docs/evaluation/answer-scoring/README.md).
 *
 * Usage:
 *   answer-calibration.ts page DIR OUT.html
 *   answer-calibration.ts disagreements DIR LABELS-A LABELS-B OUT.html
 *   answer-calibration.ts report DIR LABELS-A LABELS-B [CONSENSUS]
 * DIR holds set.json, key.json and scores.json.
 */
import { join } from 'node:path';
import { labelPage } from '@/scripts/retrieval-eval/answer-label-page';
import {
  allowedVerdicts,
  isAccurate,
  VERDICTS,
  type Score,
  type Verdict,
} from '@/scripts/retrieval-eval/answer-scoring';
import { check, hash, object } from '@/scripts/retrieval-eval/corpus';

export type LabelItem = { id: string; question: string; reference: string; answer: string };
export type LabelSet = { version: 1; hash: string; items: LabelItem[] };
export type LabelKey = {
  version: 1;
  set: string;
  reader: { model: string; version: string };
  /** One row per reader answer; answers that are the same share an item. */
  answers: { item: string; question: string; arm: string; set: string; slice: string }[];
};
export type Labeller = 'A' | 'B' | 'consensus';
export type Labels = {
  version: 1;
  kind: 'human-labels';
  set: string;
  labeller: Labeller;
  labels: Record<string, { verdict: Verdict; referenceDoubtful: boolean }>;
};
/** The thresholds of the N2 specification (docs/roadmap-after-1.0.md). */
export const MINIMUM_KAPPA = 0.8;
export const MAXIMUM_ARM_DIFFERENCE = 3;

export const labelSetHash = (items: LabelItem[]) => hash(JSON.stringify(items));

/**
 * Cohen's kappa of two raters over the same items: observed agreement
 * corrected for the agreement expected from each rater's own label rates.
 * Null when that expectation is 1 (both used one and the same label), where
 * kappa is undefined.
 */
export function cohensKappa(pairs: readonly (readonly [string, string])[]): number | null {
  if (!pairs.length) return null;
  const n = pairs.length;
  const count = (rater: 0 | 1, label: string) => pairs.filter((p) => p[rater] === label).length;
  const labels = [...new Set(pairs.flat())];
  const observed = pairs.filter(([a, b]) => a === b).length;
  // Scaled by n * n, so that "expected agreement is 1" is an exact integer test.
  const expected = labels.reduce((sum, label) => sum + count(0, label) * count(1, label), 0);
  return expected === n * n ? null : (observed * n - expected) / (n * n - expected);
}

export function parseSet(value: unknown): LabelSet {
  const set = value as LabelSet;
  check(object(value).version === 1 && Array.isArray(set.items), 'Invalid label set');
  check(set.hash === labelSetHash(set.items), 'The label set does not match its hash');
  check(new Set(set.items.map((i) => i.id)).size === set.items.length, 'Duplicate item IDs');
  return set;
}

/** Rejects labels for another set, unknown items and verdicts the reference does not allow. */
export function parseLabels(value: unknown, set: LabelSet, labeller: Labeller): Labels {
  const root = object(value);
  check(root.version === 1 && root.kind === 'human-labels', 'Not a file of human labels');
  check(root.set === set.hash, 'These labels are for another label set');
  check(root.labeller === labeller, `Expected the labels of ${labeller}`);
  const items = new Map(set.items.map((item) => [item.id, item]));
  for (const [id, entry] of Object.entries(object(root.labels))) {
    const item = items.get(id);
    check(item, `Unknown item ${id}`);
    const { verdict, referenceDoubtful } = object(entry);
    check(
      allowedVerdicts(item.reference).some((allowed) => allowed === verdict) &&
        typeof referenceDoubtful === 'boolean',
      `Invalid label for ${id}`,
    );
  }
  return value as Labels;
}
function complete(labels: Labels, ids: string[]) {
  const missing = ids.filter((id) => !labels.labels[id]);
  check(!missing.length, `${labels.labeller} has no label for ${missing.join(', ')}`);
}

export function disagreements(set: LabelSet, a: Labels, b: Labels) {
  const ids = set.items.map((item) => item.id);
  complete(a, ids);
  complete(b, ids);
  return set.items.filter(({ id }) => a.labels[id]!.verdict !== b.labels[id]!.verdict);
}

export function calibrate(
  set: LabelSet,
  key: LabelKey,
  scores: Record<string, Score>,
  a: Labels,
  b: Labels,
  consensus?: Labels,
) {
  check(key.set === set.hash, 'The key is for another label set');
  const split = disagreements(set, a, b).map((item) => item.id);
  if (split.length) {
    check(consensus, `A and B disagree on ${split.join(', ')}; pass their consensus labels`);
    complete(consensus, split);
  }
  const items = new Map(set.items.map((item) => [item.id, item]));
  check(
    key.answers.every((row) => items.has(row.item)) &&
      new Set(key.answers.map((row) => row.item)).size === items.size,
    'The key and the label set hold different items',
  );
  const unscored = set.items.filter((item) => !scores[item.id]).map((item) => item.id);
  check(!unscored.length, `The scorer has no verdict for ${unscored.join(', ')}`);
  const rows = key.answers.map((row) => {
    const { reference } = items.get(row.item)!;
    const human = (split.includes(row.item) ? consensus! : a).labels[row.item]!.verdict;
    const score = scores[row.item]!;
    check(
      allowedVerdicts(reference).includes(score.verdict),
      `The scorer's verdict for ${row.item} is not allowed`,
    );
    return {
      ...row,
      human,
      scorer: score.verdict,
      by: score.by,
      humanAccurate: isAccurate(reference, human),
      scorerAccurate: isAccurate(reference, score.verdict),
    };
  });
  const accuracy = (group: typeof rows) => {
    const human = group.filter((r) => r.humanAccurate).length;
    const scorer = group.filter((r) => r.scorerAccurate).length;
    return {
      answers: group.length,
      humanAccuracy: (100 * human) / group.length,
      scorerAccuracy: (100 * scorer) / group.length,
      differencePoints: (100 * (scorer - human)) / group.length,
    };
  };
  const grouped = (field: 'arm' | 'slice') =>
    Object.fromEntries(
      [...Map.groupBy(rows, (r) => (field === 'arm' ? r.arm : `${r.set}/${r.slice}`))]
        .toSorted(([x], [y]) => (x < y ? -1 : 1))
        .map(([name, group]) => [name, accuracy(group)]),
    );
  const kappaOf = (group: typeof rows) => cohensKappa(group.map((r) => [r.human, r.scorer]));
  const kappa = kappaOf(rows);
  const arms = grouped('arm');
  const kappaPasses = kappa !== null && kappa >= MINIMUM_KAPPA;
  const armsPass = Object.values(arms).every(
    (arm) => Math.abs(arm.differencePoints) <= MAXIMUM_ARM_DIFFERENCE,
  );
  return {
    answers: rows.length,
    items: set.items.length,
    /** The gate: scorer against the two people's consensus, over all answers. */
    kappa,
    /** Not gated. Without the answers that are exactly `NOT IN NOTES`, which no model scored. */
    kappaModelScored: kappaOf(rows.filter((r) => r.by === 'model')),
    /** Not gated. How far the two people agreed before they talked. */
    kappaBetweenPeople: cohensKappa(
      rows.map((r) => [a.labels[r.item]!.verdict, b.labels[r.item]!.verdict]),
    ),
    confusion: Object.fromEntries(
      VERDICTS.map((human) => [
        human,
        Object.fromEntries(
          VERDICTS.map((scorer) => [
            scorer,
            rows.filter((r) => r.human === human && r.scorer === scorer).length,
          ]),
        ),
      ]),
    ),
    arms,
    slices: grouped('slice'),
    scorerDisagreements: [
      ...new Set(rows.filter((r) => r.human !== r.scorer).map((r) => r.item)),
    ].toSorted(),
    referencesDoubted: set.items
      .filter(({ id }) => [a, b, consensus].some((l) => l?.labels[id]?.referenceDoubtful))
      .map((item) => item.id),
    thresholds: {
      kappa: { minimum: MINIMUM_KAPPA, met: kappaPasses },
      armDifferencePoints: { maximum: MAXIMUM_ARM_DIFFERENCE, met: armsPass },
    },
    adoptable: kappaPasses && armsPass,
  };
}

if (import.meta.main) {
  const [command, directory, ...rest] = Bun.argv.slice(2);
  check(directory && rest.length, 'Usage: see the header of this file');
  const read = (path: string) => Bun.file(path).json() as Promise<unknown>;
  const set = parseSet(await read(join(directory, 'set.json')));
  if (command === 'page') {
    await Bun.write(rest[0]!, labelPage(set.hash, set.items));
  } else {
    const [pathA, pathB, last] = rest;
    check(pathA && pathB, 'Usage: see the header of this file');
    const a = parseLabels(await read(pathA), set, 'A');
    const b = parseLabels(await read(pathB), set, 'B');
    if (command === 'disagreements') {
      check(last, 'Usage: see the header of this file');
      const split = disagreements(set, a, b);
      if (split.length)
        await Bun.write(
          last,
          labelPage(
            set.hash,
            split.map((item) => ({
              ...item,
              earlier: { A: a.labels[item.id]!.verdict, B: b.labels[item.id]!.verdict },
            })),
          ),
        );
      console.log(JSON.stringify({ disagreements: split.length }));
    } else {
      check(command === 'report', 'Usage: see the header of this file');
      const key = (await read(join(directory, 'key.json'))) as LabelKey;
      const scores = object(await read(join(directory, 'scores.json'))).scores;
      const consensus = last ? parseLabels(await read(last), set, 'consensus') : undefined;
      const report = calibrate(set, key, scores as Record<string, Score>, a, b, consensus);
      console.log(JSON.stringify(report, null, 2));
      if (!report.adoptable) process.exitCode = 1;
    }
  }
}
