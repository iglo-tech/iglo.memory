import { expect, test } from 'bun:test';
import { hash } from '@/scripts/retrieval-eval/corpus';
import { COMMON_PROTOCOL } from '@/scripts/retrieval-eval/common';
import {
  attemptBound,
  chargeAttempts,
  chargeTotal,
  currentPrices,
  priceIncreases,
  SpendingCap,
  type Prices,
} from '@/scripts/retrieval-eval/fresh-cost';
import {
  FRESH_ALLOCATION,
  FRESH_FREEZE_SHA256,
  HELDOUT3_FREEZE_SHA256,
  PROFILES,
  validateFreshFreeze,
  validateFreshLabels,
  type FreshFreeze,
} from '@/scripts/retrieval-eval/fresh-contract';
import { freshBaselineExcerpts, reviewPacket } from '@/scripts/retrieval-eval/fresh-run';
import {
  computeFresh,
  nearestRank,
  type FreshObservation,
} from '@/scripts/retrieval-eval/fresh-score';
import type { Question } from '@/scripts/retrieval-eval/labels';
import { proposalObserver } from '@/scripts/retrieval-eval/proposal-observation';

const freezePath = 'docs/evaluation/retrieval-v2-fresh-freeze.json';
const freezeBytes = await Bun.file(freezePath).bytes();
const freeze = JSON.parse(new TextDecoder().decode(freezeBytes)) as FreshFreeze;
const prices: Prices = freeze.spending.prices;
const EMBED = 'https://openrouter.ai/api/v1/embeddings';
const CHAT = 'https://openrouter.ai/api/v1/chat/completions';
const RERANK = 'https://openrouter.ai/api/v1/rerank';

test('the committed freeze binds the committed labels and corpus bytes', async () => {
  validateFreshFreeze(freeze);
  expect(hash(await Bun.file(freeze.labels.path).bytes())).toBe(freeze.labels.sha256);
  expect(hash(await Bun.file(freeze.corpus.path).bytes())).toBe(freeze.corpus.sha256);
  const doc = await Bun.file('docs/evaluation/retrieval-v2-fresh-freeze.md').text();
  expect(doc).toContain(hash(freezeBytes));
  // The runner accepts only the reviewed digest, hard-coded in the contract.
  expect(hash(freezeBytes)).toBe(FRESH_FREEZE_SHA256);
});

test('frozen gate values, comparators and cap cannot change silently', () => {
  const variants: [string, (f: FreshFreeze) => void][] = [
    ['quality', (f) => (f.gates.quality.baseline.useful8MinimumMeanDelta = 0.04)],
    ['harm', (f) => (f.gates.quality.unanswerable.maximumNonemptyCount = 2)],
    ['performance', (f) => (f.gates.performance.proposalProcessElapsedP95Ms = 20000)],
    ['performance', (f) => (f.gates.performance.maximumFailedProposalQueries = 2)],
    ['cap', (f) => (f.spending.capUsd = 4)],
    ['reservations', (f) => (f.spending.reservations.proposalSearchUsd = 0.01)],
    ['comparator', (f) => ((f.comparators.qmd as { included: boolean }).included = true)],
    ['proposal', (f) => (f.systems.proposal.minimumScore = 0.4)],
    ['bootstrap', (f) => (f.gates.quality.bootstrap.seed = 1)],
    ['pin', (f) => (f.systems.proposal.build.srcTree = 'HEAD')],
    ['retries', (f) => (f.execution.prepareAttempts = 4)],
    ['pin', (f) => Object.assign(f.systems.proposal.build, { extra: null })],
  ];
  for (const [, change] of variants) {
    const copy = structuredClone(freeze);
    change(copy);
    expect(() => validateFreshFreeze(copy)).toThrow();
  }
});

test('unknown-cost attempts are charged at their bound and never stop accounting', () => {
  const embedPayload = { model: 'qwen/qwen3-embedding-8b', input: ['q'], encoding_format: 'float' };
  const charge = chargeAttempts(
    [
      // The original failure: a transport attempt with no bill, then a retry.
      { endpoint: EMBED, payload: embedPayload, outcome: 'TRANSPORT_FAILED', cost: null },
      { endpoint: EMBED, payload: embedPayload, outcome: 'RESPONSE', status: 200, cost: 3e-7 },
    ],
    prices,
  );
  const bound =
    new TextEncoder().encode(JSON.stringify(embedPayload)).byteLength *
    prices.embedding['qwen/qwen3-embedding-8b']!;
  expect(charge).toEqual({
    knownUsd: 3e-7,
    boundedUsd: bound,
    unknownAttempts: 1,
    boundViolations: 0,
    attempts: 2,
  });
  const cap = new SpendingCap(3);
  cap.charge(chargeTotal(charge));
  expect(cap.admits(freeze.spending.reservations.proposalSearchUsd)).toBe(true);
});

test('bounds cover chat output limits and the per-document rerank query', () => {
  const chat = {
    model: 'openai/gpt-5.6-luna',
    max_tokens: 1024,
    messages: [{ role: 'user', content: 'x' }],
  };
  const size = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;
  expect(attemptBound({ endpoint: CHAT, payload: chat }, prices)).toBeCloseTo(
    size(chat) * prices.chat['openai/gpt-5.6-luna']!.prompt +
      1024 * prices.chat['openai/gpt-5.6-luna']!.completion,
    12,
  );
  const { max_tokens: _, ...unbounded } = chat;
  expect(() => attemptBound({ endpoint: CHAT, payload: unbounded }, prices)).toThrow(
    'cannot be bounded',
  );
  const rerank = { model: 'voyageai/rerank-2.5', query: 'qq', documents: ['a', 'b', 'c'] };
  expect(attemptBound({ endpoint: RERANK, payload: rerank }, prices)).toBeCloseTo(
    (size(rerank) + 2 * 3) * 5e-8,
    12,
  );
  expect(() =>
    attemptBound({ endpoint: EMBED, payload: { model: 'other/model', input: [] } }, prices),
  ).toThrow('No frozen price');
  const over = chargeAttempts(
    [{ endpoint: RERANK, payload: rerank, outcome: 'RESPONSE', status: 200, cost: 1 }],
    prices,
  );
  expect(over.boundViolations).toBe(1);
});

test('the cap admits a unit only while charges plus its reservation fit', () => {
  const cap = new SpendingCap(3);
  cap.charge(2.7);
  expect(cap.admits(0.3)).toBe(true);
  expect(cap.admits(0.35)).toBe(false);
  expect(() => cap.charge(-1)).toThrow();
});

test('price lookups use the highest listed endpoint price and flag increases', async () => {
  const listed: Record<string, Record<string, unknown>[]> = {
    'qwen/qwen3-embedding-8b': [{ prompt: '0.00000001', completion: '0' }],
    'openai/text-embedding-3-small': [{ prompt: '0.00000002', completion: '0' }],
    'openai/gpt-5.6-luna': [
      { prompt: '0.0000002', completion: '0.0000012' },
      {
        prompt: '0.0000003',
        completion: '0.0000012',
        overrides: [{ min_prompt_tokens: 272000, prompt: '0.0000006', completion: '0.0000030' }],
      },
    ],
    'voyageai/rerank-2.5': [{ prompt: '0.00000006', completion: '0' }],
  };
  const request = Object.assign(
    async (url: RequestInfo | URL) => {
      const model = /models\/(.+)\/endpoints$/.exec(String(url))![1]!;
      return Response.json({ data: { endpoints: listed[model]!.map((pricing) => ({ pricing })) } });
    },
    { preconnect: () => {} },
  );
  const current = await currentPrices(
    {
      embedding: ['qwen/qwen3-embedding-8b', 'openai/text-embedding-3-small'],
      chat: ['openai/gpt-5.6-luna'],
      rerank: ['voyageai/rerank-2.5'],
    },
    request,
  );
  expect(current.chat['openai/gpt-5.6-luna']).toEqual({ prompt: 6e-7, completion: 3e-6 });
  expect(priceIncreases(prices, current)).toEqual(['voyageai/rerank-2.5']);
  // A variant run prices only the models it calls; the replaced ones are not compared.
  const variant = { embedding: ['qwen/qwen3-embedding-8b'], chat: ['other/model'], rerank: [] };
  expect(priceIncreases(prices, { ...current, chat: {}, rerank: {} }, variant)).toEqual([]);
});

test('the observer can retain large prepare responses and read their cost', async () => {
  const big = {
    data: [{ index: 0, embedding: Array(400_000).fill(0.123456) }],
    usage: { cost: 4e-5 },
  };
  const request = Object.assign(async () => Response.json(big), { preconnect: () => {} });
  for (const [limit, cost] of [
    [undefined, null],
    [64 * 1024 * 1024, 4e-5],
  ] as const) {
    const observer = proposalObserver(request, limit);
    const response = await observer.fetch(EMBED, {
      method: 'POST',
      body: JSON.stringify({ model: 'qwen/qwen3-embedding-8b', input: ['x'] }),
    });
    await response.json();
    expect(observer.requests[0]!.cost).toBe(cost);
  }
});

test('repeated baseline snippets resolve by reported start line or stay unresolved', () => {
  const body = 'same text\nother\nsame text\n';
  const sources = new Map([['p/.agent/knowledge/a.md', body]]);
  const row = (startLine: number) => ({
    source: '.agent/knowledge/a.md',
    snippet: 'same text',
    startLine,
  });
  const [first, second, unknown] = freshBaselineExcerpts(
    { results: [row(1), row(3), row(2)] },
    'p',
    sources,
  );
  expect([first!.start, second!.start, unknown!.start]).toEqual([0, 16, null]);
});

// A synthetic fifty-question set: one source segment per question.
const segments = Array.from({ length: 52 }, (_, i) => `Segment ${String(i).padStart(2, '0')}. `);
const body = segments.join('');
const source = '.agent/knowledge/a.md';
const sources = new Map([[`p/${source}`, body]]);
const span = (i: number) => {
  const start = segments.slice(0, i).join('').length;
  return { start, end: start + segments[i]!.length };
};
const questions: Question[] = [];
for (const [slice, count] of Object.entries(FRESH_ALLOCATION))
  for (let n = 0; n < count; n++) {
    const i = questions.length,
      id = `f${String(i + 1).padStart(2, '0')}`,
      answerable = slice !== 'unanswerable';
    questions.push({
      id,
      project: 'p',
      question: `Question ${id}?`,
      family: `fresh-${id}`,
      slice: slice as Question['slice'],
      secondary: [],
      split: 'held-out',
      answerable,
      facets: answerable ? ['facet-1'] : [],
      reason: 'Synthetic',
      evidence: answerable
        ? [{ id: `${id}-e1`, source, ...span(i), grade: 2, facets: ['facet-1'], reason: 'Direct' }]
        : [],
    });
  }
const labels = (status: 'draft' | 'reviewed') => ({
  version: 1,
  status,
  reviews:
    status === 'reviewed'
      ? [
          { reviewer: 'review-a', kind: 'agent', revision: 'x' },
          { reviewer: 'review-b', kind: 'agent', revision: 'x' },
        ]
      : [],
  adjudication: status === 'reviewed' ? 'adjudicated' : null,
  questions: structuredClone(questions),
});

test('fresh labels need the frozen allocation, unique families and positive evidence', () => {
  expect(validateFreshLabels(labels('reviewed'), sources).questions).toHaveLength(50);
  expect(() => validateFreshLabels(labels('draft'), sources)).toThrow('Two distinct reviews');
  validateFreshLabels(labels('draft'), sources, 'draft');
  const broken = [
    (l: ReturnType<typeof labels>) => l.questions.pop(),
    (l: ReturnType<typeof labels>) => (l.questions[1]!.family = l.questions[0]!.family),
    (l: ReturnType<typeof labels>) => (l.questions[0]!.evidence[0]!.grade = 0),
    (l: ReturnType<typeof labels>) => (l.questions[0]!.split = 'development'),
    (l: ReturnType<typeof labels>) => (l.questions[0]!.slice = 'unanswerable'),
    (l: ReturnType<typeof labels>) => (l.questions[49]!.facets = ['facet-1']),
    (l: ReturnType<typeof labels>) => (l.questions[0]!.evidence[0]!.end = body.length + 1),
  ];
  for (const breakIt of broken) {
    const copy = labels('reviewed');
    breakIt(copy);
    expect(() => validateFreshLabels(copy, sources)).toThrow();
  }
});

test('third-set labels use g IDs and heldout3 families, and refuse the fresh namespace', () => {
  const profile = PROFILES['retrieval-v2-heldout3'];
  const third = labels('reviewed');
  for (const [i, q] of third.questions.entries()) {
    q.id = `g${String(i + 1).padStart(2, '0')}`;
    q.family = `heldout3-${q.id}`;
  }
  expect(validateFreshLabels(third, sources, 'reviewed', profile).questions).toHaveLength(50);
  expect(() => validateFreshLabels(labels('reviewed'), sources, 'reviewed', profile)).toThrow();
  const mixed = structuredClone(third);
  mixed.questions[0]!.family = 'fresh-g01';
  expect(() => validateFreshLabels(mixed, sources, 'reviewed', profile)).toThrow();
});

const h3Path = PROFILES['retrieval-v2-heldout3'].freeze;
const h3Bytes = await Bun.file(h3Path).bytes();
const h3 = JSON.parse(new TextDecoder().decode(h3Bytes)) as FreshFreeze;

test('the third freeze binds its labels and extended corpus and keeps every frozen value', async () => {
  const profile = PROFILES['retrieval-v2-heldout3'];
  validateFreshFreeze(h3, profile);
  expect(hash(h3Bytes)).toBe(HELDOUT3_FREEZE_SHA256);
  expect(await Bun.file(profile.document).text()).toContain(hash(h3Bytes));
  expect(hash(await Bun.file(h3.labels.path).bytes())).toBe(h3.labels.sha256);
  expect(hash(await Bun.file(h3.corpus.path).bytes())).toBe(h3.corpus.sha256);
  // Same gates, cost model, execution rules, comparators, baseline and models.
  for (const key of ['gates', 'spending', 'execution', 'comparators'] as const)
    expect(h3[key]).toEqual(freeze[key]);
  expect(h3.systems.baseline).toEqual(freeze.systems.baseline);
  const { retrievalRevision: _r, minimumScore: _m, build: _b, ...models } = freeze.systems.proposal;
  const { build: _h, ...h3Models } = h3.systems.proposal;
  expect(h3Models).toEqual(models);
  // The fresh freeze is not a third-set freeze, and the third set fixes no cutoff.
  expect(() => validateFreshFreeze(freeze, profile)).toThrow();
  const fixed = structuredClone(h3);
  fixed.systems.proposal.minimumScore = 0.435546875;
  expect(() => validateFreshFreeze(fixed, profile)).toThrow();
  const gate = structuredClone(h3);
  gate.gates.quality.unanswerable.maximumNonemptyCount = 2;
  expect(() => validateFreshFreeze(gate, profile)).toThrow();
});

test('the extended corpus keeps every original document, pin and license file', async () => {
  const original = await Bun.file('docs/evaluation/corpus.json').json();
  const extended = await Bun.file(h3.corpus.path).json();
  for (const project of original.projects) {
    const next = extended.projects.find((p: { id: string }) => p.id === project.id);
    expect(next.commit).toBe(project.commit);
    expect(next.url).toBe(project.url);
    expect(next.license).toEqual(project.license);
    for (const file of project.files) expect(next.files).toContainEqual(file);
  }
  expect(extended.projects.map((p: { id: string }) => p.id)).toEqual(
    original.projects.map((p: { id: string }) => p.id),
  );
});

const freezeSha = hash(freezeBytes);
const reviewHashes = { releaseFreeze: freezeSha, labels: 'l', observations: 'o' };
const excerpt = (i: number) => ({
  source,
  text: segments[i]!,
  ...span(i),
  mapping: 'exact' as const,
  misleading: null,
});
// Rendering 50 and 51 are reviewed, ungraded topical text shared by all questions.
const review = () => ({
  version: 1,
  protocol: COMMON_PROTOCOL,
  hashes: reviewHashes,
  units: questions.flatMap((q) =>
    q.evidence.map((e) => ({
      id: e.id,
      question: q.id,
      source,
      start: e.start,
      end: e.end,
      targetGrade: 2,
      facets: ['facet-1'],
      reason: 'Direct',
    })),
  ),
  legacyBindings: questions.flatMap((q) =>
    q.evidence.map((e) => ({ question: q.id, evidenceId: e.id, unitIds: [e.id], reason: 'Same' })),
  ),
  renderings: questions.flatMap((q, i) => [
    ...(q.answerable
      ? [
          {
            question: q.id,
            source,
            text: segments[i]!,
            ...span(i),
            displayGrade: 2,
            facets: ['facet-1'],
            misleading: false,
            quote: { text: segments[i]!, ...span(i) },
            credits: [{ unitId: `${q.id}-e1`, achievedGrade: 2 }],
            reason: 'Answers',
          },
        ]
      : []),
    ...[50, 51].map((j) => ({
      question: q.id,
      source,
      text: segments[j]!,
      ...span(j),
      displayGrade: 0,
      facets: [],
      misleading: false,
      quote: null,
      credits: [],
      reason: 'Topical only',
    })),
  ]),
});
const known = (usd: number) => ({
  knownUsd: usd,
  boundedUsd: 0,
  unknownAttempts: 0,
  boundViolations: 0,
  attempts: 4,
});
function observations(change: (rows: FreshObservation[]) => void = () => {}) {
  const rows: FreshObservation[] = [];
  questions.forEach((q, i) => {
    const answerable = q.answerable;
    const unsupportedIndex = i - 39;
    rows.push({
      question: q.id,
      system: 'baseline',
      kind: 'actual',
      elapsedMs: 600,
      failed: false,
      excerpts: answerable
        ? i % 2
          ? [excerpt(50), excerpt(i)]
          : [excerpt(51)]
        : unsupportedIndex < 5
          ? [excerpt(50)]
          : [],
      charge: null,
    });
    rows.push({
      question: q.id,
      system: 'proposal',
      kind: 'actual',
      elapsedMs: 5000,
      failed: false,
      excerpts: answerable ? [excerpt(i)] : unsupportedIndex === 0 ? [excerpt(51)] : [],
      charge: known(0.0008),
    });
  });
  change(rows);
  return rows;
}
const score = (rows: FreshObservation[], setupCharges = [known(0.001), known(0.002)]) =>
  computeFresh(
    freeze,
    freezeSha,
    questions,
    review(),
    reviewHashes,
    sources,
    rows,
    { capUsd: 3, chargedUsd: 0.4, stopped: false },
    setupCharges,
  );
const status = (result: ReturnType<typeof score>) =>
  Object.fromEntries(result.checks.map((c) => [c.id, c.status]));
const proposal = (rows: FreshObservation[], id: string) =>
  rows.find((r) => r.system === 'proposal' && r.question === id)!;

test('a clear improvement with bounded harm passes every frozen gate', () => {
  const result = score(observations());
  expect(result.decision).toBe('PASS');
  expect(result.comparison.useful8!.paired!.meanDelta).toBeCloseTo(20 / 39, 10);
  expect(nearestRank([5, 1, 4, 3, 2], 0.95)).toBe(5);
});

test('two nonempty unsupported answers fail the harm gate', () => {
  const result = score(observations((rows) => proposal(rows, 'f41').excerpts.push(excerpt(50))));
  expect(status(result)['unsupported.nonempty']).toBe('FAIL');
  expect(result.decision).toBe('NO_ROLLOUT');
});

test('an unknown-cost retry costs its bound instead of failing; two failures fail', () => {
  const unknownRetry = (rows: FreshObservation[]) =>
    (proposal(rows, 'f03').charge = { ...known(0.0008), boundedUsd: 0.004, unknownAttempts: 1 });
  expect(score(observations(unknownRetry)).decision).toBe('PASS');
  const result = score(
    observations((rows) => {
      for (const id of ['f01', 'f02']) {
        const row = proposal(rows, id);
        row.failed = true;
        row.excerpts = [];
      }
    }),
  );
  expect(status(result).failedQueries).toBe('FAIL');
});

test('cost p95 over the bound, a bound violation or slow p95 each fail', () => {
  const costly = score(
    observations((rows) =>
      ['f01', 'f02', 'f03'].forEach((id) => (proposal(rows, id).charge = known(0.003))),
    ),
  );
  expect(status(costly).requestCostP95).toBe('FAIL');
  const violated = score(
    observations(
      (rows) => (proposal(rows, 'f01').charge = { ...known(0.0008), boundViolations: 1 }),
    ),
  );
  expect(status(violated).costBoundViolations).toBe('FAIL');
  const prepareViolated = score(observations(), [{ ...known(0.001), boundViolations: 1 }]);
  expect(status(prepareViolated).costBoundViolations).toBe('FAIL');
  const slow = score(
    observations((rows) =>
      ['f01', 'f02', 'f03'].forEach((id) => (proposal(rows, id).elapsedMs = 15001)),
    ),
  );
  expect(status(slow).processLatencyP95).toBe('FAIL');
});

test('a failed baseline search is reported and scores zero without blocking completion', () => {
  const result = score(
    observations((rows) => {
      const row = rows.find((r) => r.system === 'baseline' && r.question === 'f02')!;
      row.failed = true;
      row.excerpts = [];
    }),
  );
  const completion = result.checks.find((c) => c.id === 'completion')!;
  expect(completion.status).toBe('PASS');
  expect((completion.evidence as { baselineFailures: string[] }).baselineFailures).toEqual(['f02']);
  expect(result.decision).toBe('PASS');
});

test('missing work or an unreviewed rendering is inconclusive, never a pass', () => {
  const missing = score(
    observations((rows) => {
      const row = proposal(rows, 'f05');
      Object.assign(row, {
        kind: 'not-run',
        elapsedMs: null,
        failed: true,
        excerpts: [],
        charge: null,
      });
    }),
  );
  expect(status(missing).completion).toBe('INCONCLUSIVE');
  expect(missing.decision).toBe('NO_ROLLOUT');
  const unreviewed = score(
    observations((rows) =>
      proposal(rows, 'f06').excerpts.push({
        ...excerpt(7),
        text: segments[7]!.slice(0, 5),
        end: span(7).start + 5,
      }),
    ),
  );
  expect(status(unreviewed).completion).toBe('INCONCLUSIVE');
  expect(status(unreviewed)['baseline.useful8']).toBe('INCONCLUSIVE');
});

test('the review packet hides systems and ranks and lists each rendering once', () => {
  const packet = reviewPacket(questions, observations());
  const first = packet.find((p) => p.question === 'f02')!;
  expect(first.renderings).toHaveLength(2);
  expect(JSON.stringify(packet)).not.toContain('proposal');
  expect(JSON.stringify(packet)).not.toContain('baseline');
});
