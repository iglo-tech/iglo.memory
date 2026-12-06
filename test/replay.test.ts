import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { join } from 'node:path';
import { readConfig } from '@/src/config';
import { expand } from '@/src/expansion';
import { PaidCache } from '@/src/paid-cache';
import { prepare } from '@/src/prepare';
import { search } from '@/src/search';
import golden from '@/test/fixtures/replay.json';
import { cleanup, fixture, repository } from '@/test/helpers';
import {
  legacyReplay,
  REPLAY_QUERIES,
  REPLAY_TIME,
  replayProvider,
  storeDigest,
  writeReplayRepository,
  type ReplayProvider,
} from '@/test/replay-fixture';

afterEach(cleanup);
const V012_PREPARE_FIELDS = ['project', 'documents', 'chunks', 'reusedVectors', 'embeddedVectors'];
/**
 * The search output without the fields added after v0.1.2: `cost` and
 * `confidence` (v0.1.3), and with v0.1.2's revision name, which changed when
 * expansion was turned off (these replays turn it on) and with the
 * Polish-aware lexical leg. Ranking and rendering must match the golden
 * searches, recorded after that lexical change; its calls and prepare output
 * are still those of v0.1.2, less `preparedAt`. The searches were rewritten
 * once more for responseVersion 3 (committed vector store: `index` and
 * `stale` added, `preparedAt` and `responseVersion` 2 gone), with their results
 * unchanged; `index.buildMs` is a time, set to 0 here. The index's storage is
 * compared through `storeDigest`.
 */
const ranking = (output: string) => {
  const {
    cost: _cost,
    confidence: _confidence,
    judge,
    ...rest
  } = JSON.parse(output) as Record<string, unknown>;
  // No recorded search reaches the answer judge's grey zone (added after v0.1.2).
  expect(judge).toEqual({ status: 'not_run' });
  const index = rest.index as Record<string, unknown>;
  return JSON.stringify({
    ...rest,
    retrievalRevision: 'qwen-luna-voyage-v2',
    index: { ...index, buildMs: 0 },
  });
};
const legacyPrepare = (output: string) => {
  const value = JSON.parse(output) as Record<string, unknown>;
  return JSON.stringify(Object.fromEntries(V012_PREPARE_FIELDS.map((key) => [key, value[key]])));
};

/**
 * The current call shape: default provider functions, transport under the
 * paid-call cache. v0.1.2 expanded every question; the product now does not
 * (EXPANSION_ENABLED), so the stage is turned on to compare like with like.
 */
async function cachedReplay(root: string, cache: PaidCache, provider: ReplayProvider) {
  setSystemTime(REPLAY_TIME);
  try {
    const config = readConfig(root);
    const prepared = await prepare(root, config, undefined, () => 'replay-key', undefined, {
      cache,
      fetch: provider.fetch,
    });
    const searches: { query: string; output: string }[] = [];
    for (const query of REPLAY_QUERIES) {
      const result = await search(root, config, query, undefined, () => 'replay-key', {
        cache,
        fetch: provider.fetch,
        expansion: expand,
      });
      searches.push({ query, output: JSON.stringify(result) });
    }
    return { prepare: JSON.stringify(prepared), store: storeDigest(root), searches };
  } finally {
    setSystemTime();
  }
}

const throwing: ReplayProvider = {
  calls: [],
  fetch: Object.assign(
    async () => {
      throw new Error('A warm replay must not reach the provider');
    },
    { preconnect: fetch.preconnect },
  ),
};

test('the legacy call shape still reproduces the recorded replay byte for byte', async () => {
  const root = repository();
  writeReplayRepository(root);
  const provider = replayProvider();
  const result = await legacyReplay(root, provider);
  expect(provider.calls.length).toBe(golden.calls);
  expect(result.store).toBe(golden.store);
  expect(legacyPrepare(result.prepare)).toBe(golden.prepare);
  expect(result.searches.map((s) => ranking(s.output))).toEqual(
    golden.searches.map((s) => s.output),
  );
}, 60_000);

test('cold and warm cache runs rank and render byte-identically to the recorded replay', async () => {
  const cache = new PaidCache(join(fixture(), 'cache'));
  const cold = repository();
  writeReplayRepository(cold);
  const provider = replayProvider();
  const first = await cachedReplay(cold, cache, provider);
  // Cold: the same provider requests as v0.1.2 and the recording, one for one.
  expect(provider.calls.length).toBe(golden.calls);
  // Warm: a fresh repository, every paid call answered by the cache.
  const warm = repository();
  writeReplayRepository(warm);
  const warmCache = new PaidCache(cache.directory);
  const second = await cachedReplay(warm, warmCache, throwing);
  expect(legacyPrepare(first.prepare)).toBe(golden.prepare);
  // Warm vectors come from the cache, not the provider: counted apart.
  expect(legacyPrepare(second.prepare)).toBe(
    golden.prepare.replace('"embeddedVectors":128', '"embeddedVectors":0'),
  );
  for (const run of [first, second]) {
    expect(run.store).toBe(golden.store);
    expect(run.searches.map((s) => ranking(s.output))).toEqual(
      golden.searches.map((s) => s.output),
    );
  }
  expect(warmCache.stats.embedding.requests).toBe(0);
  expect(warmCache.stats.expansion).toMatchObject({ cached: REPLAY_QUERIES.length, paid: 0 });
  expect(warmCache.stats.rerank).toMatchObject({ cached: REPLAY_QUERIES.length, paid: 0 });
  const warmPrepare = JSON.parse(second.prepare);
  expect(warmPrepare).toMatchObject({ cachedVectors: 128, embeddedVectors: 0 });
  expect(warmPrepare.cost).toMatchObject({ spentUsd: 0, requests: 0 });
  const lastSearch = JSON.parse(second.searches.at(-1)!.output);
  expect(lastSearch.cost.spentUsd).toBe(0);
  expect(lastSearch.cost.calls.rerank).toEqual({ cached: 1, paid: 0, requests: 0, spentUsd: 0 });
}, 60_000);

test('a new question pays only for its own calls', async () => {
  const cache = new PaidCache(join(fixture(), 'cache'));
  const root = repository();
  writeReplayRepository(root);
  const provider = replayProvider();
  await cachedReplay(root, cache, provider);
  const before = provider.calls.length;
  const config = readConfig(root);
  for (const query of [...REPLAY_QUERIES, 'Which proxy fronts the staging server?'])
    await search(root, config, query, undefined, () => 'replay-key', {
      cache,
      fetch: provider.fetch,
      expansion: expand,
    });
  // Original embedding, expansion, variant embeddings and rerank: one each.
  expect(provider.calls.slice(before)).toEqual([
    '/api/v1/embeddings',
    '/api/v1/chat/completions',
    '/api/v1/embeddings',
    '/api/v1/rerank',
  ]);
}, 60_000);
