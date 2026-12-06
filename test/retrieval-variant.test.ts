import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  variantEnvironment,
  variantFromEnvironment,
  variantOptions,
  type ProposalVariant,
} from '@/scripts/retrieval-eval/proposal-observation';
import { searchDryRun } from '@/scripts/retrieval-eval/cost-preflight';
import { parseFreshConfig } from '@/scripts/retrieval-eval/fresh-run';
import { EXPANSION_MODEL, readConfig } from '@/src/config';
import { PaidCache } from '@/src/paid-cache';
import { prepare } from '@/src/prepare';
import { search } from '@/src/search';
import { cleanup, fixture, repository } from '@/test/helpers';
import { REPLAY_QUERIES, replayProvider, writeReplayRepository } from '@/test/replay-fixture';

afterEach(cleanup);

async function prepared() {
  const root = repository();
  writeReplayRepository(root);
  const cache = new PaidCache(join(fixture(), 'cache'));
  const provider = replayProvider();
  await prepare(
    root,
    readConfig(root),
    undefined,
    () => 'replay-key',
    () => {},
    {
      cache,
      fetch: provider.fetch,
    },
  );
  /** Each upstream request as `path model`. */
  const sent: string[] = [];
  const fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(`${new URL(String(url)).pathname} ${JSON.parse(String(init?.body)).model}`);
      return provider.fetch(url, init);
    },
    { preconnect: provider.fetch.preconnect },
  );
  const run = (variant: ProposalVariant, query = REPLAY_QUERIES[0]!) =>
    search(root, readConfig(root), query, undefined, () => 'replay-key', {
      ...variantOptions(variant),
      cache,
      fetch,
    });
  return { run, sent };
}

test('no variant is the product search itself', async () => {
  const { run } = await prepared();
  const plain = await prepared();
  // Only the index build time may differ between the two repositories.
  const variant = await run({});
  const product = await plain.run({});
  variant.index.buildMs = product.index.buildMs = 0;
  expect(JSON.stringify(variant)).toBe(JSON.stringify(product));
}, 60_000);

test('variant models reach the provider and get their own cache entries', async () => {
  const { run, sent } = await prepared();
  await run({ expansionModel: EXPANSION_MODEL });
  sent.length = 0;
  await run({ expansionModel: 'other/expander', rerankModel: 'other/reranker' });
  // Embeddings are shared (this stub expands identically for any model);
  // expansion and rerank are keyed by model, so they are paid again.
  expect(sent).toEqual([
    '/api/v1/chat/completions other/expander',
    '/api/v1/rerank other/reranker',
  ]);
  sent.length = 0;
  await run({ expansionModel: 'other/expander', rerankModel: 'other/reranker' });
  expect(sent).toEqual([]);
}, 60_000);

test('expansion off sends no chat request; rerank off sends no rerank request', async () => {
  const { run, sent } = await prepared();
  // The product default: expansion off (EXPANSION_ENABLED).
  const product = await run({});
  expect(sent).toEqual([
    '/api/v1/embeddings qwen/qwen3-embedding-8b',
    '/api/v1/rerank mongodb/rerank-2.5',
  ]);
  expect(product.expansion).toEqual({ status: 'off', variants: 0, dropped: 0 });
  sent.length = 0;
  const noExpansion = await run({ expansionModel: null }, REPLAY_QUERIES[2]);
  expect(sent.map((line) => line.split(' ')[0])).toEqual(['/api/v1/embeddings', '/api/v1/rerank']);
  expect(noExpansion.expansion).toEqual({ status: 'off', variants: 0, dropped: 0 });
  sent.length = 0;
  const noRerank = await run(
    { expansionModel: EXPANSION_MODEL, rerankModel: null },
    REPLAY_QUERIES[1],
  );
  expect(sent.map((line) => line.split(' ')[0])).toEqual([
    '/api/v1/embeddings',
    '/api/v1/chat/completions',
    '/api/v1/embeddings',
  ]);
  // Fused order stands, cut to eight, with no score cut-off or abstention.
  expect(noRerank.results).toHaveLength(8);
}, 60_000);

test('a variant crosses the process boundary as environment', () => {
  const variant = { expansionModel: 'other/expander', rerankModel: null };
  expect(variantEnvironment(variant)).toEqual({
    IGLO_EVAL_EXPANSION_MODEL: 'other/expander',
    IGLO_EVAL_RERANK_MODEL: 'off',
  });
  expect(variantFromEnvironment(variantEnvironment(variant))).toEqual(variant);
  expect(variantFromEnvironment({})).toEqual({
    expansionModel: undefined,
    rerankModel: undefined,
  });
});

test('only a measurement run may name a variant, and only valid model IDs', () => {
  const base = {
    repository: '/r',
    freeze: 'f.json',
    freezeSha256: '0'.repeat(64),
    corpusRoot: '/c',
    storage: '/s',
    baselineExecutable: '/b',
    baselineExecutableSha256: '0'.repeat(64),
    bun: '/bun',
  };
  expect(() => parseFreshConfig({ ...base, proposal: { rerankModel: null } })).toThrow(
    'Only a measurement run',
  );
  const measurement = { ...base, mode: 'measurement' };
  expect(
    parseFreshConfig({ ...measurement, proposal: { expansionModel: 'a/b', rerankModel: null } })
      .proposal,
  ).toEqual({ expansionModel: 'a/b', rerankModel: null });
  expect(() =>
    parseFreshConfig({ ...measurement, proposal: { expansionModel: 'no slash' } }),
  ).toThrow('Invalid proposal variant');
  expect(() => parseFreshConfig({ ...measurement, proposal: { temperature: 1 } })).toThrow(
    'Invalid proposal variant',
  );
});

test('the dry run checks the cache for the run variant, not the default calls', async () => {
  const root = repository();
  writeReplayRepository(root);
  const directory = join(fixture(), 'cache');
  const cache = new PaidCache(directory);
  const provider = replayProvider();
  await prepare(
    root,
    readConfig(root),
    undefined,
    () => 'replay-key',
    () => {},
    {
      cache,
      fetch: provider.fetch,
    },
  );
  const query = REPLAY_QUERIES[0]!;
  await search(root, readConfig(root), query, undefined, () => 'replay-key', {
    cache,
    fetch: provider.fetch,
  });
  expect(await searchDryRun(root, query, directory)).toBe(true);
  expect(await searchDryRun(root, query, directory, { expansionModel: 'other/expander' })).toBe(
    false,
  );
  expect(await searchDryRun(root, query, directory, { rerankModel: 'other/reranker' })).toBe(false);
}, 60_000);
