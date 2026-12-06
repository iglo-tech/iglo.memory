// check.sh: serial
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { JUDGE_EFFORT, JUDGE_MODEL } from '@/src/config';
import { AppError } from '@/src/errors';
import {
  judge,
  JUDGE_PASSAGE_CHARACTERS,
  JUDGE_PASSAGES,
  JUDGE_PROMPT,
  JUDGE_SCHEMA,
  judgeRequest,
  parseJudge,
  quoted,
  type JudgePassage,
} from '@/src/judge';
import { PaidCache } from '@/src/paid-cache';
import { prepare } from '@/src/prepare';
import {
  ABSTENTION,
  JUDGE_TIMEOUT_MS,
  JUDGE_ZONE,
  judged,
  judgePassages,
  search,
} from '@/src/search';
import { buildIndex } from '@/src/build-index';
import { cleanup, fixture, repository } from '@/test/helpers';

afterEach(cleanup);

const PASSAGES: JudgePassage[] = [
  {
    source: '.agent/knowledge/infra.md',
    section: 'Infra > SSH',
    text: '- SSH: tylko klucze ed25519\n',
  },
  {
    source: '.agent/knowledge/coolify.md',
    section: 'Coolify',
    text: '- hasło: fake-Zx9\n- port 8000',
  },
];
const reply = (entries: unknown, model = JUDGE_MODEL, extra: object = {}) => ({
  id: 'gen-1',
  model,
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: JSON.stringify({ passages: entries }), ...extra },
    },
  ],
  usage: { cost: 0.00007 },
});

test('the judge request pins the model, the schema and the data boundary', () => {
  const payload = judgeRequest('jak logować się po ssh', PASSAGES);
  expect(payload).toMatchObject({
    model: JUDGE_MODEL,
    reasoning: { effort: JUDGE_EFFORT },
    response_format: { type: 'json_schema', json_schema: { name: JUDGE_SCHEMA, strict: true } },
  });
  const schema = payload.response_format.json_schema.schema.properties.passages;
  expect([schema.minItems, schema.maxItems]).toEqual([2, 2]);
  expect(payload.messages[0]).toEqual({ role: 'system', content: JUDGE_PROMPT });
  expect(JSON.parse(payload.messages[1]!.content)).toEqual({
    question: 'jak logować się po ssh',
    passages: PASSAGES.map((p, i) => ({ index: i + 1, ...p })),
  });
  expect(() => judgeRequest(' ', PASSAGES)).toThrow(AppError);
  expect(() => judgeRequest('q', [])).toThrow(AppError);
  expect(() =>
    judgeRequest('q', [{ ...PASSAGES[0]!, text: 'x'.repeat(JUDGE_PASSAGE_CHARACTERS + 1) }]),
  ).toThrow(AppError);
});

test('an answer counts only with a verbatim quote of its passage', () => {
  expect(
    parseJudge(
      reply([
        { index: 1, quote: 'SSH: tylko klucze ed25519.', answers: true },
        { index: 2, quote: '', answers: false },
      ]),
      PASSAGES,
    ),
  ).toEqual({ answering: [0], unquoted: 0 });
  // A quote the passage does not hold, or an empty one, is not an answer.
  expect(
    parseJudge(
      reply([
        { index: 1, quote: 'SSH przez hasło', answers: true },
        { index: 2, quote: '', answers: true },
      ]),
      PASSAGES,
    ),
  ).toEqual({ answering: [], unquoted: 2 });
  expect(quoted('hasło: fake-Zx9 … port 8000', PASSAGES[1]!.text)).toBe(true);
  expect(quoted('port 8000 … hasło', PASSAGES[1]!.text)).toBe(false);
  expect(quoted('- **SSH:**  tylko   klucze', PASSAGES[0]!.text)).toBe(true);
  expect(quoted('...', PASSAGES[0]!.text)).toBe(false);
  // The shortest span of a value is often a bare number: it is kept whole.
  const server =
    'The server runs on port 8080 at 192.168.1.10. PIN 1234. Released 2026-01-05.\n- ssh: 22';
  for (const value of ['8080', '192.168.1.10', '1234', '2026-01-05', '22', '22.', '- 22'])
    expect({ value, quoted: quoted(value, server) }).toEqual({ value, quoted: true });
  expect(quoted('port 8080', server)).toBe(true);
  // A number must stand on its own in the passage, and must be there.
  for (const value of ['808', '10', '2026', '9090', '1.10'])
    expect({ value, quoted: quoted(value, server) }).toEqual({ value, quoted: false });
  // Only real list markers are stripped: `1. ` and `1) ` at the start.
  expect(quoted('1. Install Bun', '1. Install Bun\n2. Run it')).toBe(true);
  expect(quoted('2) Run it', '1) Install Bun\n2) Run it')).toBe(true);
  // Too short or too scattered to point at an answer.
  for (const value of ['a', 'e … 1', 't...0', 'ser … run … por … 808'])
    expect({ value, quoted: quoted(value, server) }).toEqual({ value, quoted: false });
  expect(quoted('server … port … PIN', server)).toBe(true);
  // The envelope is the contract: anything else fails the judge, not the search.
  const bad = [
    reply([{ index: 1, quote: '', answers: false }]),
    reply([
      { index: 2, quote: '', answers: false },
      { index: 1, quote: '', answers: false },
    ]),
    reply(
      [
        { index: 1, quote: '', answers: false },
        { index: 2, quote: '', answers: false },
      ],
      'openai/other',
    ),
    reply(
      [
        { index: 1, quote: '', answers: false },
        { index: 2, quote: '', answers: false },
      ],
      JUDGE_MODEL,
      { refusal: 'no' },
    ),
    { ...reply([]), choices: [{ index: 0, finish_reason: 'length', message: {} }] },
    { model: JUDGE_MODEL, choices: [] },
  ];
  for (const body of bad) expect(() => parseJudge(body, PASSAGES)).toThrow(AppError);
});

test('the judge prompt never asks to withhold anything', () => {
  expect(JUDGE_PROMPT).not.toMatch(/refus|redact|withh|sensitiv|confidential|do not reveal|safe/i);
  expect(JUDGE_PROMPT).toContain('passwords, keys, addresses and any other values');
});

test('judge calls are cached under their own kind', async () => {
  let calls = 0;
  const upstream = Object.assign(
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      const body = JSON.parse(String(init!.body));
      expect(body.response_format.json_schema.name).toBe(JUDGE_SCHEMA);
      return Response.json(
        reply([
          { index: 1, quote: 'tylko klucze ed25519', answers: true },
          { index: 2, quote: '', answers: false },
        ]),
      );
    },
    { preconnect: fetch.preconnect },
  );
  const cache = new PaidCache(mkdtempSync(join(fixture(), 'cache-')));
  const ask = () =>
    judge(
      'jak logować się po ssh',
      PASSAGES,
      'key',
      { deadline: performance.now() + 5000 },
      cache.fetch(upstream),
    );
  expect(await ask()).toEqual({ answering: [0], unquoted: 0 });
  expect(await ask()).toEqual({ answering: [0], unquoted: 0 });
  expect(calls).toBe(1);
  expect(cache.stats.judge).toMatchObject({ paid: 1, cached: 1, usd: 0.00007 });
  expect(cache.stats.expansion).toMatchObject({ paid: 0, cached: 0 });
});

// Every passage has cosine 0.8 to the question; the reranker's score `s` gives
// a lift of s - 0.8 (src/search.ts, `abstains`).
const QUESTION = 'jakie jest hasło do panelu';
async function notes() {
  const root = repository();
  const directory = join(root, '.agent/knowledge');
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  await Bun.write(
    join(directory, 'infra.md'),
    '# Coolify\nhasło do panelu: fake-Zx9-Pass-0000\n\n# Kawa\nV60, 15 g na 250 ml\n',
  );
  const config = { project: 'fixture', embedding: { model: 'openai/text-embedding-3-small' } };
  const embedding = async (inputs: string[]) =>
    inputs.map((input) => (input.endsWith(QUESTION) ? [0.8, 0.6] : [1, 0]));
  await prepare(root, config, embedding, () => 'fixture');
  const ask = (score: number, options: Parameters<typeof search>[5] = {}) =>
    search(root, config, QUESTION, embedding, () => 'fixture', {
      abstention: ABSTENTION,
      reranking: async (_query, documents) =>
        documents
          .map((document, index) => ({
            index,
            score: document.includes('fake-Zx9') ? score : 0.1,
          }))
          .sort((a, b) => b.score - a.score || a.index - b.index),
      ...options,
    });
  return { root, config, ask };
}

test('the judge runs only in the grey zone below abstention', async () => {
  expect(judged(0.7, 0.8, ABSTENTION)).toBe(true);
  expect(judged(0.7, 0.8 + 0.16, ABSTENTION)).toBe(false);
  expect(judged(JUDGE_ZONE.minimumScore - 0.01, 0.5, ABSTENTION)).toBe(false);
  expect(judged(0.8, 0.7, ABSTENTION)).toBe(false);
  expect(judged(0.7, 0.8, null)).toBe(false);
  const { ask } = await notes();
  let asked = 0;
  const judging = async () => {
    asked++;
    return { answering: [0], unquoted: 0 };
  };
  // Kept by the rule: no judge.
  expect(await ask(0.9, { judging })).toMatchObject({
    found: true,
    confidence: 'high',
    judge: { status: 'not_run' },
  });
  // Too far below the rule: abstain without asking.
  expect(await ask(0.6, { judging })).toMatchObject({
    found: false,
    judge: { status: 'not_run' },
  });
  expect(asked).toBe(0);
});

test('a judged answer is returned with low confidence; no answer abstains', async () => {
  const { root, config, ask } = await notes();
  let seen: JudgePassage[] = [];
  const answered = await ask(0.7, {
    judging: async (query, passages) => {
      expect(query).toBe(QUESTION);
      seen = [...passages];
      return { answering: [0], unquoted: 0 };
    },
  });
  expect(answered).toMatchObject({ found: true, confidence: 'low', judge: { status: 'answered' } });
  expect(answered.results[0]!.snippet).toContain('fake-Zx9-Pass-0000');
  // The best passages in rerank order, below the score cutoff too, with their
  // whole text: nothing is filtered.
  expect(seen).toEqual([
    {
      source: '.agent/knowledge/infra.md',
      section: 'Coolify',
      text: '# Coolify\nhasło do panelu: fake-Zx9-Pass-0000\n\n',
    },
    { source: '.agent/knowledge/infra.md', section: 'Kawa', text: '# Kawa\nV60, 15 g na 250 ml\n' },
  ]);
  // Only the passages above the cutoff are returned, unless the judge quoted one.
  expect(answered.results.map((r) => r.heading)).toEqual(['Coolify']);
  // A quoted passage below the cutoff is returned too, before the passages the
  // judge did not quote, so the top result is one it quoted.
  const below = await ask(0.7, { judging: async () => ({ answering: [1], unquoted: 0 }) });
  expect(below).toMatchObject({ found: true, confidence: 'low', judge: { status: 'answered' } });
  expect(below.results.map((r) => r.heading)).toEqual(['Kawa', 'Coolify']);
  expect(below.results.map((r) => r.score)).toEqual([1, 0.5]);
  // Quoted passages keep rerank order among themselves, whatever the judge's order.
  const both = await ask(0.7, { judging: async () => ({ answering: [1, 0], unquoted: 0 }) });
  expect(both.results.map((r) => r.heading)).toEqual(['Coolify', 'Kawa']);
  const snapshot = buildIndex(root, config).index;
  expect(judgePassages(snapshot, [], QUESTION)).toEqual([]);
  const none = await ask(0.7, { judging: async () => ({ answering: [], unquoted: 1 }) });
  expect(none).toMatchObject({
    found: false,
    reason: 'no_relevant_passages',
    judge: { status: 'not_answered' },
    results: [],
  });
  // `judging: null` turns the stage off: abstain as before it existed.
  expect(await ask(0.7, { judging: null })).toMatchObject({
    found: false,
    judge: { status: 'not_run' },
  });
});

test('a judge failure or timeout never fails the search', async () => {
  const { ask } = await notes();
  for (const [error, reason] of [
    [
      new AppError('JUDGE_FAILED', { stage: 'judge', reason: 'invalid_response' }),
      'invalid_response',
    ],
    [new AppError('SEARCH_TIMEOUT'), 'timeout'],
    [new Error('boom'), 'internal'],
  ] as const)
    expect(
      await ask(0.7, {
        judging: async () => {
          throw error;
        },
      }),
    ).toMatchObject({
      found: false,
      reason: 'no_relevant_passages',
      judge: { status: 'failed', reason },
    });
  // The real client over a provider that fails twice: one retry, then abstain.
  let chats = 0;
  const failing = Object.assign(
    async () => {
      chats++;
      return new Response('upstream error', { status: 503 });
    },
    { preconnect: fetch.preconnect },
  );
  expect(await ask(0.7, { fetch: failing })).toMatchObject({
    found: false,
    judge: { status: 'failed', reason: 'provider' },
  });
  expect(chats).toBe(2);
  // A provider that never answers: the judge gives up before the search deadline.
  const hanging = Object.assign(
    (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
    { preconnect: fetch.preconnect },
  );
  const started = performance.now();
  const slow = await ask(0.7, { fetch: hanging, deadline: performance.now() + 1500 });
  expect(slow).toMatchObject({ found: false, judge: { status: 'failed', reason: 'timeout' } });
  expect(performance.now() - started).toBeLessThan(1500);
});

test('a long passage is sent as the window around its best match', async () => {
  const root = repository();
  const directory = join(root, '.agent/knowledge');
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  // A code block stays one passage however long it is.
  const filler = 'ordinary words here\n'.repeat(80);
  await Bun.write(
    join(directory, 'long.md'),
    `# Long\n\`\`\`text\n${filler}needle answer\n${filler}\`\`\`\n`,
  );
  const config = { project: 'fixture', embedding: { model: 'openai/text-embedding-3-small' } };
  await prepare(
    root,
    config,
    async (inputs) => inputs.map(() => [1, 0]),
    () => 'fixture',
  );
  const snapshot = buildIndex(root, config).index;
  const chunk = snapshot.chunks.find((c) => c.text.includes('needle answer'))!;
  const [passage] = judgePassages(snapshot, [{ chunk, score: 0.7 }], 'needle');
  expect(Array.from(chunk.text).length).toBeGreaterThan(JUDGE_PASSAGE_CHARACTERS);
  expect(Array.from(passage!.text)).toHaveLength(JUDGE_PASSAGE_CHARACTERS);
  expect(passage!.text).toContain('needle answer');
  expect(chunk.text).toContain(passage!.text);
  // A passage below the score cutoff is sent too; at most JUDGE_PASSAGES are.
  expect(judgePassages(snapshot, [{ chunk, score: 0.1 }], 'needle')).toHaveLength(1);
  const many = Array.from({ length: JUDGE_PASSAGES + 2 }, (_, i) => ({
    chunk,
    score: 0.9 - i / 10,
  }));
  expect(judgePassages(snapshot, many, 'needle')).toHaveLength(JUDGE_PASSAGES);
});

test('the judge gives up at its own cap, well before the search deadline', async () => {
  const { ask } = await notes();
  const hanging = Object.assign(
    (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
    { preconnect: fetch.preconnect },
  );
  const started = performance.now();
  // The default 30-second search deadline: only the judge's cap applies.
  const result = await ask(0.7, { fetch: hanging });
  const elapsed = performance.now() - started;
  expect(result).toMatchObject({ found: false, judge: { status: 'failed', reason: 'timeout' } });
  expect(elapsed).toBeGreaterThanOrEqual(JUDGE_TIMEOUT_MS - 50);
  expect(elapsed).toBeLessThan(JUDGE_TIMEOUT_MS + 1000);
}, 10_000);
