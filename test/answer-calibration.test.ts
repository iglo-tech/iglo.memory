import { expect, test } from 'bun:test';
import {
  calibrate,
  calibrationId,
  cohensKappa,
  disagreements,
  labelsFingerprint,
  parseKey,
  parseLabels,
  parseScores,
  parseSet,
  type LabelItem,
  type LabelKey,
  type Labeller,
  type Labels,
} from '@/scripts/retrieval-eval/answer-calibration';
import { labelPage } from '@/scripts/retrieval-eval/answer-label-page';
import { blind, readReferences } from '@/scripts/retrieval-eval/answer-pilot';
import { ARMS } from '@/scripts/retrieval-eval/answer-reader';
import { calibrationQuestions, readSets } from '@/scripts/retrieval-eval/answer-questions';
import { answersHash, type Score, type Verdict } from '@/scripts/retrieval-eval/answer-scoring';

const FOLDER = 'docs/evaluation/answer-scoring';
const repeat = (count: number, a: string, b: string) =>
  Array.from({ length: count }, () => [a, b] as const);

test("Cohen's kappa matches hand-computed values", () => {
  // Cohen's textbook 2x2 table: observed 0.70, expected 0.50.
  expect(
    cohensKappa([
      ...repeat(20, 'yes', 'yes'),
      ...repeat(5, 'yes', 'no'),
      ...repeat(10, 'no', 'yes'),
      ...repeat(15, 'no', 'no'),
    ]),
  ).toBeCloseTo(0.4, 12);
  // Three labels: observed 0.9, expected 0.5*0.4 + 0.3*0.4 + 0.2*0.2 = 0.36.
  expect(
    cohensKappa([
      ...repeat(4, 'a', 'a'),
      ...repeat(1, 'a', 'b'),
      ...repeat(3, 'b', 'b'),
      ...repeat(1, 'c', 'c'),
      ...repeat(1, 'c', 'c'),
    ]),
  ).toBeCloseTo((0.9 - 0.36) / 0.64, 12);
  expect(cohensKappa([...repeat(3, 'a', 'a'), ...repeat(2, 'b', 'b')])).toBe(1);
  expect(cohensKappa([...repeat(1, 'a', 'b'), ...repeat(1, 'b', 'a')])).toBe(-1);
  // One label for everything: chance agreement is certain, so kappa says nothing.
  expect(cohensKappa(repeat(5, 'a', 'a'))).toBeNull();
  expect(cohensKappa([])).toBeNull();
});

/** Two arms of `n` answers each; every item is its own answer. */
function example(n: number) {
  const items: LabelItem[] = Array.from({ length: 2 * n }, (_, i) => ({
    id: `a${i}`,
    question: `q${i}`,
    reference: i % 4 === 3 ? 'NOT IN NOTES' : 'Paris',
    answer: `answer ${i}`,
  }));
  const set = { version: 1 as const, hash: answersHash(items), items };
  const key: LabelKey = {
    version: 1,
    set: set.hash,
    reader: { model: 'r', version: 'v' },
    answers: items.map((item, i) => ({
      item: item.id,
      question: item.question,
      arm: i < n ? 'one' : 'two',
      set: 'g',
      slice: 's',
    })),
  };
  const truth = (i: number): Verdict =>
    i % 4 === 3 ? 'abstained' : i % 4 === 2 ? 'incorrect' : 'correct';
  const labels = (labeller: Labeller, change: Record<string, Verdict> = {}): Labels => ({
    version: 1,
    kind: 'human-labels',
    calibration: calibrationId(set),
    labeller,
    labels: Object.fromEntries(
      items.map((item, i) => [
        item.id,
        { verdict: change[item.id] ?? truth(i), referenceDoubtful: false },
      ]),
    ),
  });
  const scores = (change: Record<string, Verdict> = {}): { scores: Record<string, Score> } => ({
    scores: Object.fromEntries(
      items.map((item, i) => [item.id, { verdict: change[item.id] ?? truth(i), by: 'model' }]),
    ),
  });
  return { set, key, labels, scores };
}

test('the scorer is adoptable only within both thresholds', () => {
  const { set, key, labels, scores } = example(40);
  const run = (change: Record<string, Verdict>) =>
    calibrate(set, key, scores(change), labels('A'), labels('B'));
  expect(run({})).toMatchObject({ answers: 80, kappa: 1, kappaBetweenPeople: 1, adoptable: true });

  // One net error in 40 is 2.5 points, two are 5.
  expect(run({ a0: 'incorrect' })).toMatchObject({
    arms: { one: { differencePoints: -2.5 }, two: { differencePoints: 0 } },
    scorerDisagreements: ['a0'],
    adoptable: true,
  });
  const biased = run({ a0: 'incorrect', a1: 'incorrect' });
  expect(biased.kappa).toBeGreaterThan(0.8);
  expect(biased.arms.one!.differencePoints).toBe(-5);
  expect(biased.thresholds.armDifferencePoints.met).toBe(false);
  expect(biased.adoptable).toBe(false);

  // Errors that cancel out keep the accuracy, and kappa catches them.
  const swapped: Record<string, Verdict> = {};
  for (let i = 0; i < 40; i += 4) {
    swapped[`a${i}`] = 'incorrect';
    swapped[`a${i + 2}`] = 'correct';
  }
  const noisy = run(swapped);
  expect(noisy.arms.one!.differencePoints).toBe(0);
  expect(noisy.thresholds.kappa.met).toBe(false);
  expect(noisy.adoptable).toBe(false);
});

test('answers that share an item count once each', () => {
  const { set, key, labels, scores } = example(4);
  key.answers.push({ ...key.answers[0]!, arm: 'two' });
  const report = calibrate(set, key, scores(), labels('A'), labels('B'));
  expect(report).toMatchObject({ answers: 9, items: 8, arms: { two: { answers: 5 } } });
});

test('disagreements between the two people need their consensus', () => {
  const { set, key, labels, scores } = example(4);
  const a = labels('A');
  const b = labels('B', { a1: 'incorrect' });
  expect(disagreements(set, a, b).map((item) => item.id)).toEqual(['a1']);
  expect(() => calibrate(set, key, scores(), a, b)).toThrow('a1');
  const consensus: Labels = {
    ...labels('consensus'),
    settles: labelsFingerprint(a, b),
    labels: { a1: { verdict: 'incorrect', referenceDoubtful: true } },
  };
  expect(calibrate(set, key, scores(), a, b, consensus)).toMatchObject({
    scorerDisagreements: ['a1'],
    referencesDoubted: ['a1'],
  });
  // B changes a label later: the old consensus settled something else.
  const later = labels('B', { a1: 'abstained' });
  expect(() => calibrate(set, key, scores(), a, later, consensus)).toThrow('other versions');
});

test('labels are checked against the set they were made for', () => {
  const { set, key, labels, scores } = example(4);
  expect(parseLabels(labels('A'), set, 'A')).toEqual(labels('A'));
  expect(() => parseLabels(labels('A'), set, 'B')).toThrow('labels of B');
  expect(() => parseLabels({ ...labels('A'), calibration: set.hash }, set, 'A')).toThrow('another');
  expect(() => parseLabels({ ...labels('A'), kind: 'model' }, set, 'A')).toThrow('human');
  // a3 is unanswerable, so nothing can be a correct answer to it.
  expect(() => parseLabels(labels('A', { a3: 'correct' }), set, 'A')).toThrow('a3');
  const partial = labels('B');
  delete partial.labels.a2;
  expect(() => calibrate(set, key, scores(), labels('A'), partial)).toThrow('a2');
  expect(() => parseSet({ ...set, hash: 'x' })).toThrow('hash');
});

test('blinding merges equal answers and hides where they came from', async () => {
  const [question] = calibrationQuestions(await readSets('.'));
  const row = { question: question!, reference: 'r' };
  const { items, key } = blind([
    { ...row, arm: 'full-context', answer: 'same' },
    { ...row, arm: 'closed-book', answer: 'other' },
    { ...row, arm: 'iglo.memory', answer: 'same' },
  ]);
  expect(items).toHaveLength(2);
  expect(key[0]!.item).toBe(key[2]!.item);
  expect(key[0]!.item).not.toBe(key[1]!.item);
  for (const item of items)
    expect(Object.keys(item).toSorted()).toEqual(['answer', 'id', 'question', 'reference']);
});

test('the page cannot be broken by an answer and passes on only what people may see', () => {
  const item = { id: 'a1', question: 'q', reference: 'r', answer: '</script><b>x' };
  const page = labelPage('hash', [Object.assign({ arm: 'secret-arm' }, item)]);
  expect(page.match(/<\/script>/g)).toHaveLength(2);
  expect(page).not.toContain('secret-arm');
  expect(page).toContain('Work alone');
  const earlier = { A: 'correct', B: 'incorrect' } as const;
  expect(labelPage('hash', [{ ...item, earlier }], 'labels')).not.toContain('Work alone');
  const data = page.match(/id="data">(.*)<\/script>/)![1]!;
  expect(JSON.parse(data).items[0].answer).toBe(item.answer);
});

test('scores and a key that do not belong to the set are refused', async () => {
  const read = (name: string) => Bun.file(`${FOLDER}/${name}`).json();
  const set = parseSet(await read('set.json'));
  const scores = await read('scores.json');
  const key: LabelKey = await read('key.json');
  const [first, ...others] = key.answers;

  expect(() => parseScores({ ...scores, set: 'x' }, set)).toThrow('another label set');
  const old = { ...scores.scorer, version: 'x' };
  expect(() => parseScores({ ...scores, scorer: old }, set)).toThrow('another version');
  const { [set.items[0]!.id]: _, ...missing } = scores.scores;
  expect(() => parseScores({ ...scores, scores: missing }, set)).toThrow('exactly');
  const phrase = Object.keys(scores.scores).find((id) => scores.scores[id].by === 'phrase')!;
  const impossible = { ...scores.scores, [phrase]: { verdict: 'incorrect', by: 'phrase' } };
  expect(() => parseScores({ ...scores, scores: impossible }, set)).toThrow(phrase);

  expect(() => parseKey({ ...key, set: 'x' }, set)).toThrow('another label set');
  expect(() => parseKey({ ...key, reader: { model: 'x' } }, set)).toThrow('another version');
  expect(() => parseKey({ ...key, answers: others }, set)).toThrow('one answer per arm');
  const repeated = [...key.answers, ...Array.from({ length: 33 }, () => first!)];
  expect(() => parseKey({ ...key, answers: repeated }, set)).toThrow('one answer per arm');
  const copied = key.answers
    .filter((row) => row.question === first!.question)
    .map((row) => ({ ...row, question: 'copy' }));
  expect(() => parseKey({ ...key, answers: [...key.answers, ...copied] }, set)).toThrow(
    'exactly once',
  );
  const other = others.find((row) => row.question !== first!.question)!;
  const mixed = [{ ...first!, item: other.item }, ...others];
  expect(() => parseKey({ ...key, answers: mixed }, set)).toThrow('mixes questions');
});

test('the committed set is complete, blinded and current', async () => {
  const read = (name: string) => Bun.file(`${FOLDER}/${name}`).json();
  const set = parseSet(await read('set.json'));
  // Both throw when the reader, the scorer or a prompt has changed: that needs a new pilot and labels.
  const key = parseKey(await read('key.json'), set);
  parseScores(await read('scores.json'), set);
  const questions = calibrationQuestions(await readSets('.'));
  const references = await readReferences(`${FOLDER}/references.jsonl`, questions);
  const items = new Map(set.items.map((item) => [item.id, item]));

  expect(key.answers.map((row) => `${row.question}/${row.arm}`).toSorted()).toEqual(
    questions.flatMap((q) => ARMS.map((arm) => `${q.id}/${arm}`)).toSorted(),
  );
  for (const row of key.answers) {
    const question = questions.find((q) => q.id === row.question)!;
    expect(items.get(row.item)).toMatchObject({
      question: question.question,
      reference: references.get(question.id)!,
    });
  }
  for (const item of set.items)
    expect(Object.keys(item).toSorted()).toEqual(['answer', 'id', 'question', 'reference']);
  // The formatter rewraps the committed page, so compare its items and its rules.
  const parts = (page: string) => ({
    data: JSON.parse(page.match(/id="data">([^]*?)<\/script>/)![1]!),
    rules: page.match(/<ul>([^]*?)<\/ul>/)![1]!.replace(/\s+/g, ''),
  });
  expect(parts(await Bun.file(`${FOLDER}/label.html`).text())).toEqual(
    parts(labelPage(calibrationId(set), set.items)),
  );
});
