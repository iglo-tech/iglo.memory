/**
 * The calibration questions for the answer scorer (docs/evaluation/answer-scoring):
 * a fixed, seeded choice spread over the slices of two public question sets,
 * the third held-out set (g) and the synthetic Polish notes (dogfood).
 */
import { check, hash, object } from '@/scripts/retrieval-eval/corpus';

export type AnswerSet = 'g' | 'dogfood';
export type AnswerQuestion = {
  id: string;
  set: AnswerSet;
  project: string;
  slice: string;
  answerable: boolean;
  question: string;
};
export const SEED = 'answer-scoring-v1';
/**
 * Per set. With three arms this gives 102 answers and 34 per arm, so one net
 * disagreement moves an arm by 2.94 points: the smallest arm for which the
 * 3-point threshold does not demand perfect agreement.
 */
export const PER_SET = 17;

export async function readSets(repository: string): Promise<AnswerQuestion[]> {
  const labels = object(
    await Bun.file(`${repository}/docs/evaluation/retrieval-v2-heldout3-labels.json`).json(),
  );
  const g = (labels.questions as Record<string, unknown>[])
    // The `iglo` documents are an old pin of this repository without a license file.
    .filter((q) => q.project !== 'iglo')
    .map((q) => ({
      id: String(q.id),
      set: 'g' as const,
      project: String(q.project),
      slice: String(q.slice),
      answerable: q.answerable === true,
      question: String(q.question),
    }));
  const dogfood = (
    await Bun.file(`${repository}/docs/evaluation/dogfood-pl/questions.jsonl`).text()
  )
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => object(JSON.parse(line)))
    .map((q) => ({
      id: String(q.id),
      set: 'dogfood' as const,
      project: 'notatki',
      slice: String(q.slice),
      answerable: q.answerable === true,
      question: String(q.query),
    }));
  return [...g, ...dogfood];
}

/** Round-robin over a set's slices, each in seeded order, until `count` are chosen. */
export function selectQuestions(questions: AnswerQuestion[], set: AnswerSet, count = PER_SET) {
  const bySlice = Map.groupBy(
    questions
      .filter((q) => q.set === set)
      .toSorted((a, b) => (hash(`${SEED}\0${a.id}`) < hash(`${SEED}\0${b.id}`) ? -1 : 1)),
    (q) => q.slice,
  );
  const slices = [...bySlice.keys()].toSorted();
  const deepest = Math.max(0, ...[...bySlice.values()].map((rows) => rows.length));
  const chosen = Array.from({ length: deepest }, (_, round) =>
    slices.flatMap((slice) => bySlice.get(slice)![round] ?? []),
  )
    .flat()
    .slice(0, count);
  check(chosen.length === count, `Set ${set} has fewer than ${count} questions`);
  return chosen;
}

export const calibrationQuestions = (questions: AnswerQuestion[]) => [
  ...selectQuestions(questions, 'g'),
  ...selectQuestions(questions, 'dogfood'),
];
