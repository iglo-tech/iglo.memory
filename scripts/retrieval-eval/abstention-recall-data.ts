// Build docs/evaluation/abstention-recall.json from abstention-capture.ts output.
// No provider calls. The raw captures stay outside the repository (they hold
// corpus excerpts); this keeps only scores, grades and evidence unit IDs.
//
// Usage:
//   bun scripts/retrieval-eval/abstention-recall-data.ts OUT.json \
//     g=G_CAPTURES.json notes=NOTES_CAPTURES.json notes-flat=FLAT_CAPTURES.json
//
// Grades. Dog-food notes (synthetic, docs/evaluation/dogfood-pl): a candidate
// passage gets grade 2 when its text contains an evidence snippet of the
// question; each snippet is one unit. g set: a displayed excerpt credits every
// label evidence unit it contains, as scoring.ts does; an excerpt that contains
// none takes the grade reviewers gave the same rendering in the third held-out
// run (review.json), or null when nobody reviewed it.
import { join } from 'node:path';
import {
  familyScores,
  passageCandidates,
  type Capture,
} from '@/scripts/retrieval-eval/abstention-capture';
import type { Question } from '@/scripts/retrieval-eval/labels';

export type RecallCandidate = {
  rerank: number;
  units: string[];
  reviewedGrade: number | null;
};
export type RecallRow = {
  set: 'g' | 'notes' | 'notes-flat';
  id: string;
  project: string;
  slice: string;
  answerable: boolean;
  query: string;
  topRerank: number;
  secondRerank: number;
  medianRerank: number;
  topCosine: number;
  unitGrades: Record<string, number>;
  /** The top eight by rerank score, before the cutoff and abstention. */
  top8: RecallCandidate[];
};

const repository = join(import.meta.dir, '../..');
const DOGFOOD = join(repository, 'docs/evaluation/dogfood-pl');

type DogfoodQuestion = {
  id: string;
  query: string;
  answerable: boolean;
  slice: string;
  evidence?: string[];
};
export async function dogfoodQuestions(): Promise<DogfoodQuestion[]> {
  return (await Bun.file(join(DOGFOOD, 'questions.jsonl')).text())
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function features(capture: Capture) {
  const scores = passageCandidates(capture).map((c) => c.rerank);
  const sorted = [...scores].sort((a, b) => a - b);
  return {
    topRerank: scores[0] ?? 0,
    secondRerank: scores[1] ?? 0,
    medianRerank: sorted[Math.floor(sorted.length / 2)] ?? 0,
    topCosine: capture.topCosine,
  };
}

async function dogfoodRows(set: 'notes' | 'notes-flat', captures: Capture[]) {
  const questions = new Map((await dogfoodQuestions()).map((q) => [q.id, q]));
  const lines = new Map<string, string[]>();
  const text = async (source: string, start: number, end: number) => {
    if (!lines.has(source))
      lines.set(source, (await Bun.file(join(DOGFOOD, set, source)).text()).split('\n'));
    return lines
      .get(source)!
      .slice(start - 1, end)
      .join('\n');
  };
  const rows: RecallRow[] = [];
  for (const capture of captures) {
    const question = questions.get(capture.id)!;
    const evidence = question.evidence ?? [];
    const units = Object.fromEntries(evidence.map((_, i) => [`e${i + 1}`, 2]));
    const top8: RecallCandidate[] = [];
    for (const c of passageCandidates(capture).slice(0, 8)) {
      const body = await text(c.source, c.startLine, c.endLine);
      top8.push({
        rerank: c.rerank,
        units: evidence.flatMap((snippet, i) => (body.includes(snippet) ? [`e${i + 1}`] : [])),
        reviewedGrade: null,
      });
    }
    rows.push({
      set,
      id: capture.id,
      project: capture.project,
      slice: question.slice,
      answerable: question.answerable,
      query: capture.query,
      ...features(capture),
      unitGrades: units,
      top8,
    });
  }
  return rows;
}

async function gRows(captures: Capture[]) {
  const labels: Question[] = (
    await Bun.file(join(repository, 'docs/evaluation/retrieval-v2-heldout3-labels.json')).json()
  ).questions;
  const byId = new Map(labels.map((q) => [q.id, q]));
  const review: {
    question: string;
    source: string;
    start: number;
    end: number;
    displayGrade: number;
  }[] = (
    await Bun.file(join(repository, 'docs/evaluation/retrieval-v2-heldout3-run/review.json')).json()
  ).renderings;
  const reviewed = new Map(
    review.map((r) => [JSON.stringify([r.question, r.source, r.start, r.end]), r.displayGrade]),
  );
  return captures.map((capture): RecallRow => {
    const question = byId.get(capture.id)!;
    const rerank = familyScores(capture);
    return {
      set: 'g',
      id: capture.id,
      project: capture.project,
      slice: question.slice,
      answerable: question.answerable,
      query: capture.query,
      ...features(capture),
      unitGrades: Object.fromEntries(question.evidence.map((e) => [e.id, e.grade])),
      top8: capture.results.map((r) => {
        const { start, end } = r.snippetSpan;
        return {
          rerank: rerank.get(r.passageId)!,
          units: question.evidence
            .filter((e) => e.source === r.source && start <= e.start && end >= e.end)
            .map((e) => e.id),
          reviewedGrade: reviewed.get(JSON.stringify([capture.id, r.source, start, end])) ?? null,
        };
      }),
    };
  });
}

if (import.meta.main) {
  const [out, ...pairs] = Bun.argv.slice(2);
  const inputs = new Map(pairs.map((pair) => pair.split('=', 2) as [string, string]));
  if (!out || !inputs.has('g') || !inputs.has('notes') || !inputs.has('notes-flat')) {
    process.stderr.write(
      'Usage: bun abstention-recall-data.ts OUT.json g=FILE notes=FILE notes-flat=FILE\n',
    );
    process.exit(1);
  }
  const read = async (key: string): Promise<Capture[]> => {
    const captures: Capture[] = (await Bun.file(inputs.get(key)!).json()).captures;
    if (captures.some((c) => c.failed)) throw new Error(`${key}: a capture failed; capture again`);
    return captures;
  };
  const rows = [
    ...(await gRows(await read('g'))),
    ...(await dogfoodRows('notes', await read('notes'))),
    ...(await dogfoodRows('notes-flat', await read('notes-flat'))),
  ];
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  const compact = rows.map((row) => ({
    ...row,
    topRerank: round(row.topRerank),
    secondRerank: round(row.secondRerank),
    medianRerank: round(row.medianRerank),
    topCosine: round(row.topCosine),
    top8: row.top8.map((c) => ({ ...c, rerank: round(c.rerank) })),
  }));
  await Bun.write(
    out,
    JSON.stringify(
      {
        version: 1,
        description:
          'Recall-first abstention recalibration. One search per question with abstention and the score cutoff off (scripts/retrieval-eval/abstention-capture.ts), reduced by scripts/retrieval-eval/abstention-recall-data.ts. Sets: g = third held-out questions g01-g50 on the extended corpus; notes and notes-flat = the synthetic Polish/English personal notes in docs/evaluation/dogfood-pl, with headed sections and as flat bullet lists. Scores are rounded to six decimals (rerank-2.5 returns that precision).',
        questions: compact,
      },
      null,
      1,
    ) + '\n',
  );
  process.stderr.write(`${rows.length} rows\n`);
}
