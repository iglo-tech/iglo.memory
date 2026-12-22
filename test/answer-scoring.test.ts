import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  allowedVerdicts,
  checkFamilies,
  isAccurate,
  isNotInNotes,
  parseVerdict,
  SCORER_MODEL,
  scoreAnswers,
  scorerRequest,
} from '@/scripts/retrieval-eval/answer-scoring';
import { READER_MODEL } from '@/scripts/retrieval-eval/answer-reader';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});
const reply = (content: string, extra: object = {}) => ({
  model: SCORER_MODEL,
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content }, ...extra }],
  usage: { cost: 0.0001 },
});
const verdict = (value: unknown) => reply(JSON.stringify({ verdict: value }));
const prices = {
  embedding: {},
  rerank: {},
  chat: { [SCORER_MODEL]: { prompt: 1e-7, completion: 5e-7 } },
};
/** A provider that answers each question with the next of its bodies, and records requests. */
function provider(bodies: unknown[]) {
  const sent: Record<string, unknown>[] = [];
  const request = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json(bodies[sent.length - 1]);
    },
    { preconnect: fetch.preconnect },
  );
  const directory = mkdtempSync(join(tmpdir(), 'answer-scoring-'));
  folders.push(directory);
  return { sent, options: { capUsd: 1, request, directory, prices, key: () => 'test-key' } };
}

test('a verdict is read from exactly the schema', () => {
  for (const value of ['correct', 'incorrect', 'abstained'] as const)
    expect(parseVerdict(verdict(value), 'Paris')).toBe(value);
  for (const body of [
    verdict('Correct'),
    verdict('partly'),
    verdict(null),
    reply('correct'),
    reply('```json\n{"verdict":"correct"}\n```'),
    reply('{"verdict":"correct","reason":"same"}'),
    reply('["correct"]'),
    reply(''),
    reply('{"verdict":"correct"}', { finish_reason: 'length' }),
    { ...verdict('correct'), model: 'another/model' },
    { ...verdict('correct'), choices: [] },
    {},
    null,
  ])
    expect(() => parseVerdict(body, 'Paris')).toThrow();
  const refused = verdict('correct');
  Object.assign(refused.choices[0]!.message, { refusal: 'no' });
  expect(() => parseVerdict(refused, 'Paris')).toThrow('refused');
});

test('an unanswerable question has no correct verdict', () => {
  expect(allowedVerdicts('NOT IN NOTES')).toEqual(['incorrect', 'abstained']);
  expect(parseVerdict(verdict('abstained'), 'NOT IN NOTES')).toBe('abstained');
  expect(() => parseVerdict(verdict('correct'), 'NOT IN NOTES')).toThrow('not allowed');
  const schema = JSON.stringify(
    scorerRequest({ question: 'q', reference: 'NOT IN NOTES', answer: 'a' }).response_format,
  );
  expect(schema).not.toContain('"correct"');
});

test('abstaining is right only when the reference is NOT IN NOTES', () => {
  expect(isAccurate('NOT IN NOTES', 'abstained')).toBe(true);
  expect(isAccurate('NOT IN NOTES', 'incorrect')).toBe(false);
  expect(isAccurate('Paris', 'abstained')).toBe(false);
  expect(isAccurate('Paris', 'correct')).toBe(true);
  expect(isAccurate('Paris', 'incorrect')).toBe(false);
});

test('only the whole phrase counts as NOT IN NOTES', () => {
  for (const text of ['NOT IN NOTES', ' not in notes.\n', '**NOT IN NOTES**', '"Not in  notes"'])
    expect(isNotInNotes(text)).toBe(true);
  for (const text of ['NOT IN NOTES, but probably 8080', 'It is not in notes', 'Paris', ''])
    expect(isNotInNotes(text)).toBe(false);
});

test('the exact phrase is scored without a call; other abstentions ask the model', async () => {
  const { sent, options } = provider([verdict('abstained')]);
  const base = { question: 'Capital?', reference: 'Paris' };
  const { scores, billed } = await scoreAnswers(
    [
      { id: 'phrase', ...base, answer: 'NOT IN NOTES' },
      { id: 'words', ...base, answer: 'The notes do not say.' },
    ],
    options,
  );
  expect(scores).toEqual({
    phrase: { verdict: 'abstained', by: 'phrase' },
    words: { verdict: 'abstained', by: 'model' },
  });
  expect(sent).toHaveLength(1);
  expect(billed).toMatchObject({ usd: 0.0001, paidCalls: 1 });
});

test('the scorer sees the question, the reference and the answer, and nothing else', async () => {
  const { sent, options } = provider([verdict('correct')]);
  const input = {
    id: 'secret-id',
    question: 'Capital?',
    reference: 'Paris',
    answer: 'Paris!',
    arm: 'secret-arm',
    passages: ['secret-passage'],
  };
  await scoreAnswers([input], options);
  const messages = sent[0]!.messages as { role: string; content: string }[];
  expect(JSON.parse(messages[1]!.content)).toEqual({
    question: 'Capital?',
    reference: 'Paris',
    answer: 'Paris!',
  });
  expect(JSON.stringify(sent[0])).not.toContain('secret');
});

test('verdicts are cached; an invalid response is a failure and is asked again', async () => {
  const { sent, options } = provider([verdict('maybe'), verdict('incorrect')]);
  const inputs = [{ id: 'x', question: 'Capital?', reference: 'Paris', answer: 'Lyon' }];
  const failed = await scoreAnswers(inputs, options);
  expect(failed.scores).toEqual({});
  expect(failed.failures).toMatchObject([{ id: 'x' }]);
  const paid = await scoreAnswers(inputs, options);
  expect(paid.scores).toEqual({ x: { verdict: 'incorrect', by: 'model' } });
  const cached = await scoreAnswers(inputs, options);
  expect(cached.scores).toEqual(paid.scores);
  expect(cached.preflight).toMatchObject({ cachedCalls: 1, estimatedUsd: 0 });
  expect(cached.billed).toMatchObject({ usd: 0, paidCalls: 0, cachedCalls: 1 });
  expect(sent).toHaveLength(2);
});

test('a 200 reply that carries an error is retried, never cached', async () => {
  const error = { ...verdict('correct'), error: { code: 503, message: 'overloaded' } };
  const { sent, options } = provider([error, verdict('correct')]);
  const inputs = [{ id: 'x', question: 'Capital?', reference: 'Paris', answer: 'Paris!' }];
  expect((await scoreAnswers(inputs, options)).scores).toEqual({
    x: { verdict: 'correct', by: 'model' },
  });
  expect(sent).toHaveLength(2);
});

test('a fully cached run needs neither a key nor prices', async () => {
  const { options } = provider([verdict('correct')]);
  const inputs = [{ id: 'x', question: 'Capital?', reference: 'Paris', answer: 'Paris!' }];
  await scoreAnswers(inputs, options);
  const { directory, request, capUsd } = options;
  const key = () => {
    throw new Error('No key');
  };
  expect((await scoreAnswers(inputs, { directory, request, capUsd, key })).scores).toEqual({
    x: { verdict: 'correct', by: 'model' },
  });
});

test('every string is a usable ID, and an empty one is refused', async () => {
  const { options } = provider([]);
  const input = { question: 'Capital?', reference: 'Paris', answer: 'NOT IN NOTES' };
  const { scores } = await scoreAnswers([{ id: '__proto__', ...input }], options);
  expect(Object.keys(scores)).toEqual(['__proto__']);
  await expect(scoreAnswers([{ id: '', ...input }], options)).rejects.toThrow('needs');
});

test('nothing is sent when the estimate is over the cap', async () => {
  const { sent, options } = provider([]);
  const inputs = [{ id: 'x', question: 'Capital?', reference: 'Paris', answer: 'Lyon' }];
  await expect(scoreAnswers(inputs, { ...options, capUsd: 1e-9 })).rejects.toThrow('cap');
  expect(sent).toHaveLength(0);
});

test('the reader and the scorer come from different model families', () => {
  expect(() => checkFamilies(READER_MODEL)).not.toThrow();
  expect(() => checkFamilies(SCORER_MODEL)).toThrow('family');
});
