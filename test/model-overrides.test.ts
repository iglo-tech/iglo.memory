import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_MODEL, DEFAULT_RERANK_MODEL, JUDGE_MODEL, type Config } from '@/src/config';
import { PaidCache } from '@/src/paid-cache';
import { prepare } from '@/src/prepare';
import { search } from '@/src/search';
import { cleanup, fixture, repository } from '@/test/helpers';
afterEach(cleanup);

// `retrieval.model` and `judge.model` replace the pinned rerank and judge
// models (src/config.ts). What a replaced model decides is `unrated`.
const KEY = 'sk-or-FAKE';
const base: Config = { project: 'fixture', embedding: { model: DEFAULT_MODEL } };
const axis = (...weights: number[]) => {
  const vector = Array.from({ length: 4096 }, () => 0);
  weights.forEach((weight, index) => (vector[index] = weight));
  return vector;
};
// Passages lie on one axis, the question between two: cosine 0.707.
const passages = async (inputs: string[]) => inputs.map(() => axis(1));
const question = async (inputs: string[]) => inputs.map(() => axis(1, 1));
const scored = (score: number) => {
  const calls: { model: string; variant?: boolean }[] = [];
  const reranking = async (
    _query: string,
    documents: string[],
    model: string,
    _key: string,
    options: { deadline: number; variant?: boolean },
  ) => {
    calls.push({ model, variant: options.variant });
    return documents.map((_, index) => ({ index, score: score - index / 1000 }));
  };
  return { calls, reranking };
};

async function notes() {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(base));
  writeFileSync(join(root, '.agent/knowledge/deploy.md'), '# Deploy\nMerge, then tag the release.');
  writeFileSync(join(root, '.agent/knowledge/other.md'), '# Other\nSomething else entirely.');
  await prepare(root, base, passages, () => KEY);
  return root;
}

test('a replaced reranker turns the calibrated cutoffs off and rates nothing', async () => {
  const root = await notes();
  // Scores far below the pinned reranker's cutoff: the default abstains.
  const pinned = scored(0.1);
  const kept = await search(root, base, 'What do we tag?', question, () => KEY, {
    expansion: null,
    judging: null,
    reranking: pinned.reranking,
  });
  expect(kept.found).toBe(false);
  expect(pinned.calls).toEqual([{ model: DEFAULT_RERANK_MODEL, variant: undefined }]);
  const replaced = scored(0.1);
  const config = { ...base, retrieval: { model: 'cohere/rerank-v3.5' } };
  const result = await search(root, config, 'What do we tag?', question, () => KEY, {
    expansion: null,
    judging: null,
    reranking: replaced.reranking,
  });
  expect(replaced.calls).toEqual([{ model: 'cohere/rerank-v3.5', variant: true }]);
  expect(result).toMatchObject({ found: true, confidence: 'unrated' });
  expect(result.results.map((entry) => entry.source)).toContain('.agent/knowledge/deploy.md');
});

test('a replaced judge is asked by its ID, and the answer it keeps is unrated', async () => {
  const root = await notes();
  for (const [config, model, confidence] of [
    [base, JUDGE_MODEL, 'low'],
    [{ ...base, judge: { model: 'openai/gpt-7-nano' } }, 'openai/gpt-7-nano', 'unrated'],
  ] as const) {
    const asked: (string | undefined)[] = [];
    // In the grey zone: the rerank score is above the cutoff, its lift (0.6 - 0.707) below the rule.
    const result = await search(root, config, 'What do we tag?', question, () => KEY, {
      expansion: null,
      reranking: scored(0.6).reranking,
      judging: async (_query, _passages, _key, _options, _request, judgeModel) => {
        asked.push(judgeModel);
        return { answering: [0], unquoted: 0 };
      },
    });
    expect(asked).toEqual([model]);
    expect(result).toMatchObject({ found: true, judge: { status: 'answered' }, confidence });
  }
});

/** A provider stub that answers rerank and judge calls as any model, counting them. */
function provider() {
  const calls: { path: string; model: string }[] = [];
  const request = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).slice(String(url).lastIndexOf('/') + 1);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ path, model: body.model as string });
      if (path === 'rerank') {
        const documents = body.documents as string[];
        return Response.json({
          model: body.model,
          results: documents.map((text, index) => ({
            index,
            relevance_score: 0.6 - index / 1000,
            document: { text },
          })),
          usage: { cost: 0.001 },
        });
      }
      if (path === 'completions') {
        const messages = body.messages as { role: string; content: string }[];
        const input = JSON.parse(messages.find((message) => message.role === 'user')!.content) as {
          passages: unknown[];
        };
        return Response.json({
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  passages: input.passages.map((_, index) => ({
                    index: index + 1,
                    answers: false,
                    quote: '',
                  })),
                }),
              },
            },
          ],
          usage: { cost: 0.001 },
        });
      }
      throw new Error('unexpected endpoint ' + path);
    },
    { preconnect: () => {} },
  ) as typeof fetch;
  return { calls, request };
}

test('cached rerank and judge replies are kept apart per model', async () => {
  const root = await notes();
  const cache = new PaidCache(join(fixture(), 'cache'));
  const upstream = provider();
  const run = (config: Config) =>
    search(root, config, 'What do we tag?', question, () => KEY, {
      expansion: null,
      cache,
      fetch: upstream.request,
    });
  const rerankA = { ...base, retrieval: { model: 'cohere/rerank-v3.5' } };
  const rerankB = { ...base, retrieval: { model: 'cohere/rerank-v4' } };
  const judgeA = { ...base, judge: { model: 'openai/gpt-7-nano' } };
  for (const config of [rerankA, rerankA, rerankB, base, base, judgeA, judgeA]) await run(config);
  expect(upstream.calls).toEqual([
    { path: 'rerank', model: 'cohere/rerank-v3.5' },
    { path: 'rerank', model: 'cohere/rerank-v4' },
    // The pinned reranker and judge: the grey zone asks the judge.
    { path: 'rerank', model: DEFAULT_RERANK_MODEL },
    { path: 'completions', model: JUDGE_MODEL },
    // The pinned reranker's reply is cached; the replaced judge is asked anew.
    { path: 'completions', model: 'openai/gpt-7-nano' },
  ]);
});
