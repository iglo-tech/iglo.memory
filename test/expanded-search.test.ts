// check.sh: serial
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '@/src/config';
import type { embed } from '@/src/embedding';
import { AppError } from '@/src/errors';
import { EXPANSION_MODEL } from '@/src/config';
import { expand } from '@/src/expansion';
import { prepare } from '@/src/prepare';
import { fuseCandidates, search } from '@/src/search';
import { requestSearchJson } from '@/src/search-transport';
import { readSnapshot } from '@/src/store';
import { budgetFor, QWEN_MODEL } from '@/src/token-budget';
import { cleanup, repository } from '@/test/helpers';

const config: Config = { project: 'expanded fixture', embedding: { model: QWEN_MODEL } };
const vector = () => [1, ...Array<number>(4095).fill(0)];
const noOp: typeof expand = async () => ({ lex: [], vec: [], hyde: [], dropped: 0 });
afterEach(cleanup);
async function prepared() {
  const root = repository();
  const source = join(root, '.agent/knowledge');
  mkdirSync(source, { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  await Bun.write(
    join(source, 'settings.md'),
    '# Settings\nConfiguration lives in the prepared index.',
  );
  await Bun.write(
    join(source, 'language.md'),
    '# Polish\nWyszukiwanie dokumentacji obsługuje pytania.',
  );
  await prepare(
    root,
    config,
    async (inputs) => inputs.map(vector),
    () => 'fixture',
  );
  rmSync(source, { recursive: true });
  return root;
}

test('typed expansion embeds semantic queries with instructions and HyDE as plain text', async () => {
  const root = await prepared();
  const calls: string[][] = [];
  let credentials = 0;
  const result = await search(
    root,
    config,
    'Gdzie są ustawienia?',
    async (inputs, model, key) => {
      expect(model).toBe(QWEN_MODEL);
      expect(key).toBe('fixture');
      calls.push(inputs);
      return inputs.map(vector);
    },
    () => {
      credentials++;
      return 'fixture';
    },
    {
      reranking: async (_query, documents) => documents.map((_, index) => ({ index, score: 1 })),
      minimumScore: 0,
      abstention: null,
      expansion: async (query, key, options) => {
        expect(query).toBe('Gdzie są ustawienia?');
        expect(key).toBe('fixture');
        expect(options.signal).toBeDefined();
        return {
          lex: ['Settings'],
          vec: ['Where are settings?'],
          hyde: ['Documentation about configuration location.'],
        };
      },
    },
  );
  expect(credentials).toBe(1);
  expect(calls).toEqual([
    [budgetFor(QWEN_MODEL).formatQuery('Gdzie są ustawienia?')],
    [
      budgetFor(QWEN_MODEL).formatQuery('Where are settings?'),
      'Documentation about configuration location.',
    ],
  ]);
  expect(result.query).toBe('Gdzie są ustawienia?');
  expect(result.results).toHaveLength(2);
  expect(JSON.stringify(result.results)).not.toContain(
    'Documentation about configuration location.',
  );
});

test('lex-only and all-empty expansion require only the original embedding', async () => {
  const root = await prepared();
  for (const expansion of [noOp, async () => ({ lex: ['Settings'], vec: [], hyde: [] })]) {
    let calls = 0;
    const result = await search(
      root,
      config,
      'configuration',
      async (inputs) => {
        calls++;
        expect(inputs).toEqual([budgetFor().formatQuery('configuration')]);
        return inputs.map(vector);
      },
      () => 'fixture',
      {
        expansion,
        reranking: async (_query, documents) => documents.map((_, index) => ({ index, score: 1 })),
        minimumScore: 0,
        abstention: null,
      },
    );
    expect(calls).toBe(1);
    expect(result.results.some((item) => item.source.endsWith('settings.md'))).toBe(true);
  }
});

test('search reports dropped expansion variants and keeps searching with the rest', async () => {
  const root = await prepared();
  const respond = (value: unknown): typeof fetch =>
    Object.assign(
      async () =>
        Response.json({
          model: EXPANSION_MODEL,
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: JSON.stringify(value) },
            },
          ],
        }),
      { preconnect: fetch.preconnect },
    );
  const run = async (value: unknown) => {
    const embedded: string[][] = [];
    const result = await search(
      root,
      config,
      'Where is settings.md?',
      async (inputs) => {
        embedded.push(inputs);
        return inputs.map(vector);
      },
      () => 'fixture',
      {
        expansion: (query, key, options) => expand(query, key, options, respond(value)),
        reranking: async (_query, documents) => documents.map((_, index) => ({ index, score: 1 })),
        minimumScore: 0,
      },
    );
    return { result, embedded };
  };
  const complete = await run({ lex: ['settings.md location'], vec: [], hyde: [] });
  expect(complete.result.expansion).toEqual({ status: 'complete', variants: 1, dropped: 0 });
  const partial = await run({
    lex: ['settings.md location', 'config.md location'],
    vec: ['Where is the settings file?'],
    hyde: [],
  });
  expect(partial.result.expansion).toEqual({ status: 'partial', variants: 1, dropped: 2 });
  expect(partial.embedded).toHaveLength(1);
  // Every variant dropped: only the original question drives retrieval, and the
  // response says so instead of failing the search.
  const skipped = await run({ lex: ['config.md location'], vec: ['Where is the file?'], hyde: [] });
  expect(skipped.result.expansion).toEqual({ status: 'skipped', variants: 0, dropped: 2 });
  expect(skipped.embedded).toEqual([[budgetFor().formatQuery('Where is settings.md?')]]);
  expect(skipped.result.results.some((item) => item.source.endsWith('settings.md'))).toBe(true);
  // The envelope and JSON shape remain a hard contract.
  await expect(run({ lex: ['one', 'two', 'three'], vec: [], hyde: [] })).rejects.toMatchObject({
    code: 'EXPANSION_FAILED',
  });
});

function untilAborted(signal: AbortSignal | undefined, settled: () => void): Promise<number[][]> {
  if (!signal) throw new Error('missing sibling cancellation signal');
  return new Promise((_, reject) => {
    const abort = () => {
      settled();
      reject(new AppError('EMBEDDING_FAILED'));
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

test('expansion failure cancels and settles original embedding, preserving causal error', async () => {
  const root = await prepared();
  let settled = false;
  const cause = new AppError('EXPANSION_FAILED', {
    stage: 'expansion',
    reason: 'invalid_response',
  });
  const embedding: typeof embed = async (
    _inputs,
    _model,
    _key,
    _dimensions,
    _request,
    _sleep,
    options,
  ) =>
    untilAborted(options?.signal, () => {
      settled = true;
    });
  await expect(
    search(root, config, 'settings', embedding, () => 'fixture', {
      expansion: async () => {
        throw cause;
      },
    }),
  ).rejects.toBe(cause);
  expect(settled).toBe(true);
});

test('original embedding failure cancels and settles expansion, preserving causal error', async () => {
  const root = await prepared();
  let settled = false;
  const cause = new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'provider' });
  const expansion: typeof expand = async (_query, _key, options) => {
    await untilAborted(options.signal, () => {
      settled = true;
    });
    return { lex: [], vec: [], hyde: [], dropped: 0 };
  };
  await expect(
    search(
      root,
      config,
      'settings',
      async () => {
        throw cause;
      },
      () => 'fixture',
      {
        expansion,
        reranking: async (_query, documents) => documents.map((_, index) => ({ index, score: 1 })),
        minimumScore: 0,
        abstention: null,
      },
    ),
  ).rejects.toBe(cause);
  expect(settled).toBe(true);
});

test('total deadline aborts both inference branches and settles before search rejects', async () => {
  const root = await prepared();
  let settled = 0;
  const stalledRequest: typeof fetch = Object.assign(
    async () => new Response(new ReadableStream<Uint8Array>()),
    { preconnect: fetch.preconnect },
  );
  const wait = async (options: { deadline: number; signal?: AbortSignal } | undefined) => {
    if (!options) throw new Error('missing shared deadline');
    try {
      await requestSearchJson(
        'https://fixture.invalid',
        {},
        { ...options, maxBytes: 1024, code: 'EMBEDDING_FAILED' },
        stalledRequest,
      );
    } finally {
      settled++;
    }
  };
  const embedding: typeof embed = async (
    _inputs,
    _model,
    _key,
    _dimensions,
    _request,
    _sleep,
    options,
  ) => {
    await wait(options);
    return [vector()];
  };
  const expansion: typeof expand = async (_query, _key, options) => {
    await wait(options);
    return { lex: [], vec: [], hyde: [], dropped: 0 };
  };
  await expect(
    search(root, config, 'settings', embedding, () => 'fixture', {
      expansion,
      deadline: performance.now() + 100,
    }),
  ).rejects.toMatchObject({ code: 'SEARCH_TIMEOUT' });
  expect(settled).toBe(2);
});

test('weighted fusion protects original top-eight union against expansion-only votes', async () => {
  const root = await prepared();
  const base = readSnapshot(root, config).chunks[0]!;
  const candidate = (id: number) => ({
    chunk: { ...base, source: `file-${id}.md`, passageId: `passage-${id}` },
    score: 1,
  });
  const vectorList = Array.from({ length: 40 }, (_, i) => candidate(i));
  const lexical = Array.from({ length: 40 }, (_, i) => candidate(i + 40));
  const additions = Array.from({ length: 40 }, (_, i) => candidate(i + 80));
  const fused = fuseCandidates({ vector: vectorList, lexical }, [additions, additions, additions]);
  expect(fused).toHaveLength(40);
  for (const item of [...vectorList.slice(0, 8), ...lexical.slice(0, 8)]) {
    expect(fused.some((value) => value.chunk.passageId === item.chunk.passageId)).toBe(true);
  }
  const weighted = fuseCandidates({ vector: [candidate(1)], lexical: [] }, [[candidate(2)]]);
  expect(weighted.map((item) => item.chunk.passageId)).toEqual(['passage-1', 'passage-2']);
  expect(weighted[0]!.score).toBeCloseTo(2 / 61);
  expect(weighted[1]!.score).toBeCloseTo(1 / 61);
});

test('the default Qwen profile abstains by rerank lift over the best cosine', async () => {
  const root = await prepared();
  const ask = (queryVector: number[]) =>
    search(
      root,
      config,
      'configuration',
      async (inputs) => inputs.map(() => queryVector),
      () => 'fixture',
      {
        expansion: noOp,
        reranking: async (_query, documents) =>
          documents.map((_, index) => ({ index, score: 0.8 })),
        // The rule alone: the answer judge (test/judge.test.ts) would call a provider.
        judging: null,
      },
    );
  // Cosine 1 against every passage: a 0.8 rerank score, below the confident
  // score, shows no lift, so no answer.
  expect(await ask(vector())).toMatchObject({
    found: false,
    reason: 'no_relevant_passages',
    results: [],
  });
  // Cosine 0.6: the same rerank score is a clear lift.
  const lifted = await ask([0.6, 0.8, ...Array<number>(4094).fill(0)]);
  expect(lifted.found).toBe(true);
  expect(lifted).toMatchObject({ confidence: 'high' });
  expect(lifted.results.length).toBeGreaterThan(0);
  // Cosine 0.76: a lift of 0.04 keeps the results, flagged low confidence.
  const weak = await ask([0.76, 0.65, ...Array<number>(4094).fill(0)]);
  expect(weak).toMatchObject({ found: true, confidence: 'low' });
  expect(weak.results.length).toBeGreaterThan(0);
  // Cosine 0.79: a lift of 0.01 is too small.
  expect(await ask([0.79, 0.613, ...Array<number>(4094).fill(0)])).toMatchObject({
    found: false,
    results: [],
  });
});

test('an open question is answered by an on-topic passage the reranker scores below its cosine', async () => {
  const root = await prepared();
  const ask = (query: string, queryVector: number[], score = 0.75) =>
    search(
      root,
      config,
      query,
      async (inputs) => inputs.map(() => queryVector),
      () => 'fixture',
      {
        expansion: noOp,
        reranking: async (_query, documents) => documents.map((_, index) => ({ index, score })),
        judging: null,
      },
    );
  // Best cosine 0.81, rerank 0.75: lift -0.06. A value question abstains; an
  // open one (how does X look) keeps its results, flagged low confidence.
  const topical = [0.81, 0.5864, ...Array<number>(4094).fill(0)];
  expect(await ask('which port does the configuration use', topical)).toMatchObject({
    found: false,
    results: [],
  });
  const open = await ask('jak wygląda configuration', topical);
  expect(open).toMatchObject({ found: true, confidence: 'low' });
  expect(open.results.length).toBeGreaterThan(0);
  // Rerank 0.75 is above the topic score (0.61): even a lift of -0.10 keeps
  // an open question's results.
  const higher = [0.85, 0.5268, ...Array<number>(4094).fill(0)];
  expect(await ask('how does the configuration work', higher)).toMatchObject({ found: true });
  // Below the topic score and the open lift (-0.0875) it abstains.
  expect(await ask('how does the configuration work', higher, 0.6)).toMatchObject({
    found: false,
    results: [],
  });
});
