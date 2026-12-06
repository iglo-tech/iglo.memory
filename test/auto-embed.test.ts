// check.sh: serial
import { afterEach, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateConfig, type Config } from '@/src/config';
import { AppError } from '@/src/errors';
import { PaidCache } from '@/src/paid-cache';
import { prepare } from '@/src/prepare';
import { autoEmbedCap } from '@/src/pricing';
import { search } from '@/src/search';
import { cleanup, fixture } from '@/test/helpers';
import { embedder, notes, provider, QWEN, quiet, treeState } from '@/test/v1-fixture';

afterEach(cleanup);
const key = () => 'key';
const NEW_NOTE = '# Canary\n\nCanary deploys reach one zone first.\n';
/** A prepared repository with one note prepare has not seen. */
async function stale(extra: Record<string, string> = { '.agent/knowledge/canary.md': NEW_NOTE }) {
  const root = notes({
    '.agent/knowledge/auth.md': '# Auth\n\nRefresh tokens rotate after every refresh.\n',
  });
  await prepare(root, QWEN, embedder().embedding, key);
  for (const [path, text] of Object.entries(extra)) writeFileSync(join(root, path), text);
  return root;
}
const cache = () => new PaidCache(join(fixture(), 'cache'));
const run = (
  root: string,
  query: string,
  upstream: ReturnType<typeof provider>,
  options: Record<string, unknown> = {},
  config: Config = QWEN,
) =>
  search(root, config, query, undefined, key, {
    ...quiet,
    cache: cache(),
    fetch: upstream.fetch,
    ...options,
  });

test('missing vectors are embedded into the cache, which the next search reads first', async () => {
  const root = await stale();
  const directory = join(fixture(), 'cache');
  const first = provider();
  const before = treeState(root);
  const result = await run(root, 'canary deploys', first, { cache: new PaidCache(directory) });
  expect(result).toMatchObject({
    responseVersion: 3,
    found: true,
    stale: true,
    index: { unembedded: 0, autoEmbedded: 1 },
    // Every unit has a vector again: abstention applies.
    confidence: 'high',
  });
  expect(result.results[0]!.source).toBe('.agent/knowledge/canary.md');
  expect(result).not.toHaveProperty('preparedAt');
  expect(first.sent).toHaveLength(2);
  expect(treeState(root)).toEqual(before);
  // The next search takes them from the cache: only the question is sent.
  const second = provider();
  const again = await run(root, 'canary deploys', second, { cache: new PaidCache(directory) });
  expect(again).toMatchObject({ stale: true, index: { autoEmbedded: 1, unembedded: 0 } });
  expect(second.sent.flat().join('')).not.toContain('Canary deploys reach');
  expect(again.cost.calls.embedding.cached).toBeGreaterThanOrEqual(1);
  // prepare takes them from the cache too, without a request.
  const third = provider();
  const prepared = await prepare(root, QWEN, undefined, key, undefined, {
    cache: new PaidCache(directory),
    fetch: third.fetch,
  });
  expect(third.sent).toEqual([]);
  expect(prepared).toMatchObject({ cachedVectors: 1, embeddedVectors: 0, written: 1 });
});

test('over the cap nothing is embedded; units without vectors stay in BM25', async () => {
  const root = await stale();
  for (const options of [{ autoEmbedCapUsd: 0 }, { autoEmbedCapUsd: 1e-12 }]) {
    const upstream = provider();
    const result = await run(root, 'canary deploys', upstream, options);
    expect(result).toMatchObject({
      found: true,
      stale: true,
      // The rule was calibrated with every passage scored by cosine.
      confidence: 'unrated',
      index: { unembedded: 1, autoEmbedded: 0, vectors: 1 },
    });
    expect(result.results.map((item) => item.source)).toContain('.agent/knowledge/canary.md');
    expect(upstream.sent).toHaveLength(1);
  }
  // search.autoEmbedCapUsd in the configuration does the same.
  const config = { ...QWEN, search: { autoEmbedCapUsd: 0 } };
  const upstream = provider();
  const result = await run(root, 'canary deploys', upstream, {}, config);
  expect(result.index.autoEmbedded).toBe(0);
  expect(upstream.sent).toHaveLength(1);
});

test('the cap: environment over configuration over the default; invalid values fail', () => {
  expect(autoEmbedCap(QWEN, {})).toBe(0.01);
  expect(autoEmbedCap({ ...QWEN, search: { autoEmbedCapUsd: 0.5 } }, {})).toBe(0.5);
  expect(
    autoEmbedCap(
      { ...QWEN, search: { autoEmbedCapUsd: 0.5 } },
      { IGLO_MEMORY_AUTO_EMBED_CAP_USD: '0' },
    ),
  ).toBe(0);
  expect(autoEmbedCap(QWEN, { IGLO_MEMORY_AUTO_EMBED_CAP_USD: '' })).toBe(0.01);
  for (const value of ['abc', '-1', '1e3', 'Infinity'])
    expect(() => autoEmbedCap(QWEN, { IGLO_MEMORY_AUTO_EMBED_CAP_USD: value })).toThrow(
      expect.objectContaining({ code: 'SETTING_INVALID' }),
    );
  for (const search of [{ autoEmbedCapUsd: -1 }, { autoEmbedCapUsd: '1' }, 5, null])
    expect(() => validateConfig({ ...QWEN, search })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  expect(validateConfig({ ...QWEN, search: { autoEmbedCapUsd: 0 } }).search).toEqual({
    autoEmbedCapUsd: 0,
  });
});

test('32 missing units go out as one request, with no backup request, however slow', async () => {
  // One passage and 31 list items: 32 units of one Qwen batch.
  const list = Array.from({ length: 31 }, (_, i) => `- rollout step ${i} waits for zone ${i}`);
  const root = await stale({
    '.agent/knowledge/rollout.md': `# Rollout\n\nThe rollout steps:\n\n${list.join('\n')}\n`,
  });
  const upstream = provider(4096, async (inputs) => {
    // Slower than the question's backup delay (750 ms); a body over 512 KiB.
    if (inputs.length > 1) await Bun.sleep(1000);
    return undefined;
  });
  const result = await run(root, 'rollout step', upstream);
  const batches = upstream.sent.filter((inputs) => inputs.length > 1);
  expect(batches).toHaveLength(1);
  expect(batches[0]).toHaveLength(32);
  expect(result).toMatchObject({ index: { autoEmbedded: 32, unembedded: 0 }, stale: true });
}, 20_000);

test('a rejected key, exhausted credits or an unavailable model fail the search', async () => {
  const root = await stale();
  for (const [status, code] of [
    [401, 'API_KEY_REJECTED'],
    [402, 'CREDITS_EXHAUSTED'],
    [404, 'MODEL_UNAVAILABLE'],
  ] as const) {
    const upstream = provider(4096, (inputs) =>
      inputs.some((input) => input.includes('Canary'))
        ? new Response(JSON.stringify({ error: { code: status, message: 'no' } }), { status })
        : undefined,
    );
    const error = await run(root, 'canary deploys', upstream).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
  }
});

test('other provider failures leave units unembedded and the search goes on', async () => {
  const root = await stale();
  const failures: [string, (inputs: string[]) => Promise<Response> | Response | undefined][] = [
    ['5xx', () => new Response('{"error":{"code":503}}', { status: 503 })],
    ['429', () => new Response('{"error":{"code":429}}', { status: 429 })],
    ['rejected', () => new Response('{"error":{"code":400,"message":"bad"}}', { status: 400 })],
  ];
  for (const [name, reply] of failures) {
    const upstream = provider(4096, (inputs) =>
      inputs.some((input) => input.includes('Canary')) ? reply(inputs) : undefined,
    );
    const result = await run(root, 'canary deploys', upstream);
    expect(result, name).toMatchObject({
      found: true,
      stale: true,
      confidence: 'unrated',
      index: { unembedded: 1, autoEmbedded: 0 },
    });
    expect(result.results.map((item) => item.source)).toContain('.agent/knowledge/canary.md');
  }
}, 30_000);

test('auto-embedding that runs out of its time is dropped, not the search', async () => {
  const root = await stale();
  const upstream = provider(4096, async (inputs) => {
    if (inputs.some((input) => input.includes('Canary'))) await Bun.sleep(4000);
    return undefined;
  });
  // Its share of a 9.5 s deadline ends 8 s before the deadline, after 1.5 s.
  const started = performance.now();
  const result = await run(root, 'canary deploys', upstream, {
    deadline: performance.now() + 9500,
  });
  expect(performance.now() - started).toBeLessThan(4000);
  expect(result).toMatchObject({ found: true, stale: true, index: { unembedded: 1 } });
}, 20_000);

test('without a key search still fails with API_KEY_MISSING', async () => {
  const root = await stale();
  const error = await search(
    root,
    QWEN,
    'canary',
    undefined,
    () => {
      throw new AppError('API_KEY_MISSING');
    },
    { ...quiet, cache: cache(), fetch: provider().fetch },
  ).catch((e: unknown) => e);
  expect((error as AppError).code).toBe('API_KEY_MISSING');
});

test('with no vector at all, any question vector is accepted and BM25 answers', async () => {
  // Never prepared, nothing may be embedded.
  const root = notes({ '.agent/knowledge/a.md': '# Alpha\n\nAlpha ships on Mondays.\n' });
  const upstream = provider(3);
  const result = await run(root, 'alpha mondays', upstream, { autoEmbedCapUsd: 0 });
  expect(result).toMatchObject({
    found: true,
    stale: true,
    confidence: 'unrated',
    index: { vectors: 0, unembedded: 1 },
  });
});

test('nothing to rerank is an empty answer, with the index report', async () => {
  const root = notes({ '.agent/knowledge/a.md': '# Alpha\n\nAlpha ships on Mondays.\n' });
  let reranked = false;
  const result = await run(root, 'zebra', provider(3), {
    autoEmbedCapUsd: 0,
    reranking: async () => {
      reranked = true;
      return [];
    },
  });
  expect(reranked).toBe(false);
  expect(result).toMatchObject({
    responseVersion: 3,
    found: false,
    reason: 'no_relevant_passages',
    results: [],
    stale: true,
    index: { vectors: 0, unembedded: 1 },
  });
});
