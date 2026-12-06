import { afterEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_RERANK_MODEL } from '@/src/config';
import { AppError } from '@/src/errors';
import { expansionRequest, parseExpansion } from '@/src/expansion';
import { cacheDirectory, PaidCache } from '@/src/paid-cache';
import { prepareCap } from '@/src/pricing';
import { parseRerank } from '@/src/rerank';
import { cleanup, fixture } from '@/test/helpers';

afterEach(cleanup);
const BASE = 'https://openrouter.ai/api/v1';
const vector = (seed: number, dimensions = 8) =>
  Array.from({ length: dimensions }, (_, i) => (seed + 1) * 0.1 + i * 0.013);

/** A provider stub that records every request body it receives. */
function provider(respond?: (path: string, body: Record<string, unknown>) => Response) {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const request = async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ path, body });
    if (respond) return respond(path, body);
    if (path.endsWith('/embeddings'))
      return Response.json({
        data: (body.input as string[]).map((text, index) => ({
          index,
          embedding: vector(text.length, (body.dimensions as number) ?? 8),
        })),
        usage: { cost: 0.001 * (body.input as string[]).length },
      });
    if (path.endsWith('/chat/completions'))
      return Response.json({
        model: body.model,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: '{"lex":[],"vec":[],"hyde":[]}' },
          },
        ],
        usage: { cost: 0.0002 },
      });
    return Response.json({
      model: body.model,
      results: (body.documents as string[]).map((text, index) => ({
        index,
        relevance_score: 1 / (index + 1),
        document: { text },
      })),
      usage: { cost: 0.00005 },
    });
  };
  return { requests, fetch: Object.assign(request, { preconnect: fetch.preconnect }) };
}
const post = (cached: typeof fetch, path: string, body: unknown) =>
  cached(`${BASE}${path}`, { method: 'POST', body: JSON.stringify(body) }).then(
    (response) => response.json() as Promise<Record<string, unknown>>,
  );
const embeddings = (input: string[], extra: object = {}) => ({
  model: 'qwen/qwen3-embedding-8b',
  input,
  encoding_format: 'float',
  ...extra,
});
const vectorsOf = (body: Record<string, unknown>) =>
  (body.data as { index: number; embedding: number[] }[])
    .toSorted((a, b) => a.index - b.index)
    .map((item) => item.embedding.map((v) => Math.fround(v)));
const chat = (system: string, user: string) => ({
  model: 'openai/gpt-5.6-luna',
  max_tokens: 1024,
  messages: [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ],
});
const files = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

test('embeddings are cached per input and replay the same float32 vectors', async () => {
  const directory = join(fixture(), 'cache');
  const upstream = provider();
  const cache = new PaidCache(directory);
  const cached = cache.fetch(upstream.fetch);
  const cold = await post(cached, '/embeddings', embeddings(['alpha', 'beta']));
  // A cold request with no duplicates is forwarded exactly as built.
  expect(upstream.requests[0]!.body).toEqual(embeddings(['alpha', 'beta']));
  const again = new PaidCache(directory);
  const warm = await post(
    again.fetch(upstream.fetch),
    '/embeddings',
    embeddings(['beta', 'alpha']),
  );
  expect(upstream.requests).toHaveLength(1);
  expect(vectorsOf(warm)).toEqual(vectorsOf(cold).toReversed());
  expect(again.stats.embedding).toMatchObject({ cached: 2, paid: 0, requests: 0, usd: 0 });
  // A partial hit sends only the missing inputs, once each, and keeps caller order.
  const mixed = await post(
    again.fetch(upstream.fetch),
    '/embeddings',
    embeddings(['gamma', 'alpha', 'gamma']),
  );
  expect(upstream.requests[1]!.body.input).toEqual(['gamma']);
  expect(vectorsOf(mixed)).toEqual(
    [vector(5), vector(5), vector(5)].map((v) => v.map(Math.fround)),
  );
  expect(again.stats.embedding).toMatchObject({ cached: 3, paid: 1, requests: 1, usd: 0.001 });
  // Entries are owner-only, and no temporary file survives.
  for (const path of files(directory)) {
    expect(path).not.toContain('.tmp-');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  }
});

test('a model or dimensions change is a miss', async () => {
  const upstream = provider();
  const cache = new PaidCache(join(fixture(), 'cache'));
  const cached = cache.fetch(upstream.fetch);
  await post(cached, '/embeddings', embeddings(['alpha']));
  await post(
    cached,
    '/embeddings',
    embeddings(['alpha'], { model: 'openai/text-embedding-3-small' }),
  );
  await post(cached, '/embeddings', embeddings(['alpha'], { dimensions: 4 }));
  await post(cached, '/embeddings', embeddings(['alpha'], { dimensions: 4 }));
  expect(upstream.requests).toHaveLength(3);
  // A stored vector of another length never answers a caller that expects one.
  expect(cache.readVector('qwen/qwen3-embedding-8b', null, 'alpha', 8)).toHaveLength(8);
  expect(cache.readVector('qwen/qwen3-embedding-8b', null, 'alpha', 4096)).toBeUndefined();
  expect(cache.readVector('qwen/qwen3-embedding-8b', 4, 'alpha')).toHaveLength(4);
});

test('a prompt-version or model change invalidates cached LLM output', async () => {
  const upstream = provider();
  const cache = new PaidCache(join(fixture(), 'cache'));
  const cached = cache.fetch(upstream.fetch);
  await post(cached, '/chat/completions', chat('prompt v1', 'Where are keys?'));
  await post(cached, '/chat/completions', chat('prompt v1', 'Where are keys?'));
  expect(upstream.requests).toHaveLength(1);
  await post(cached, '/chat/completions', chat('prompt v2', 'Where are keys?'));
  await post(cached, '/chat/completions', {
    ...chat('prompt v1', 'Where are keys?'),
    max_tokens: 512,
  });
  await post(cached, '/chat/completions', {
    ...chat('prompt v1', 'Where are keys?'),
    model: 'x/y',
  });
  await post(cached, '/chat/completions', chat('prompt v1', 'Where are tokens?'));
  expect(upstream.requests).toHaveLength(5);
  expect(cache.stats.expansion).toMatchObject({ cached: 1, paid: 5 });
});

test('rerank is keyed by model, query and the ordered documents', async () => {
  const upstream = provider();
  const cache = new PaidCache(join(fixture(), 'cache'));
  const cached = cache.fetch(upstream.fetch);
  const body = { model: DEFAULT_RERANK_MODEL, query: 'q', documents: ['a', 'b'], top_n: 2 };
  const first = await post(cached, '/rerank', body);
  expect(await post(cached, '/rerank', body)).toEqual(first);
  await post(cached, '/rerank', { ...body, documents: ['b', 'a'] });
  await post(cached, '/rerank', { ...body, query: 'other' });
  expect(upstream.requests).toHaveLength(3);
});

test('failed or unusable responses are never cached', async () => {
  let status = 500;
  const upstream = provider((path, body) =>
    path.endsWith('/chat/completions')
      ? Response.json({
          model: body.model,
          choices: [{ index: 0, finish_reason: 'length', message: { content: '{' } }],
          usage: { cost: 0.0001 },
        })
      : new Response('{}', { status }),
  );
  const cache = new PaidCache(join(fixture(), 'cache'));
  const cached = cache.fetch(upstream.fetch);
  const response = await cached(`${BASE}/embeddings`, {
    method: 'POST',
    body: JSON.stringify(embeddings(['alpha'])),
  });
  expect(response.status).toBe(500);
  status = 200;
  await post(cached, '/embeddings', embeddings(['alpha']));
  await post(cached, '/chat/completions', chat('p', 'q'));
  await post(cached, '/chat/completions', chat('p', 'q'));
  expect(upstream.requests).toHaveLength(4);
  expect(cache.stats.embedding).toMatchObject({ requests: 2, unknownCostRequests: 2 });
  expect(cache.stats.expansion).toMatchObject({ requests: 2, usd: 0.0002 });
});

test('a response the product parser rejects is not cached, so the next call recovers', async () => {
  let good = false;
  const upstream = provider((path, body) => {
    if (path.endsWith('/chat/completions'))
      return Response.json({
        model: body.model,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            // Well-shaped, but not the expansion schema: search rejects it.
            message: { role: 'assistant', content: good ? '{"lex":[],"vec":[],"hyde":[]}' : '{}' },
          },
        ],
        usage: { cost: 0.0002 },
      });
    const documents = body.documents as string[];
    return Response.json({
      model: body.model,
      // Bad: results without the echoed document, which the parser requires.
      results: documents.map((text, index) => ({
        index,
        relevance_score: 0.5,
        ...(good ? { document: { text } } : {}),
      })),
      usage: { cost: 0.00005 },
    });
  });
  const cache = new PaidCache(join(fixture(), 'cache'));
  const cached = cache.fetch(upstream.fetch);
  const rerank = { model: DEFAULT_RERANK_MODEL, query: 'q', documents: ['a', 'b'], top_n: 2 };
  const expansion = expansionRequest('Where are keys?');
  await post(cached, '/chat/completions', expansion);
  await post(cached, '/rerank', rerank);
  good = true;
  for (let i = 0; i < 2; i++) {
    expect(
      parseExpansion(await post(cached, '/chat/completions', expansion), 'Where are keys?'),
    ).toMatchObject({ lex: [], vec: [], hyde: [] });
    expect(parseRerank(await post(cached, '/rerank', rerank), rerank.documents)).toHaveLength(2);
  }
  // Bad once, good once, then cached.
  expect(upstream.requests).toHaveLength(4);
  expect(cache.stats.expansion).toMatchObject({ cached: 1, paid: 2 });
  expect(cache.stats.rerank).toMatchObject({ cached: 1, paid: 2 });
});

test('a body longer than its call type allows passes through unread and is not cached', async () => {
  const huge = 'x'.repeat(70 * 1024);
  const upstream = provider(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(huge));
            controller.close();
          },
        }),
      ),
  );
  const cache = new PaidCache(join(fixture(), 'cache'));
  const cached = cache.fetch(upstream.fetch);
  const body = expansionRequest('Where are keys?');
  for (let i = 0; i < 2; i++) {
    const response = await cached(`${BASE}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    expect(await response.text()).toBe(huge);
  }
  expect(upstream.requests).toHaveLength(2);
  expect(cache.stats.expansion).toMatchObject({ requests: 2, unknownCostRequests: 2 });
});

test('a corrupt or truncated entry is ignored and fetched again', async () => {
  const directory = join(fixture(), 'cache');
  const upstream = provider();
  await post(new PaidCache(directory).fetch(upstream.fetch), '/embeddings', embeddings(['alpha']));
  const [entry] = files(directory);
  const bytes = readFileSync(entry!);
  bytes[bytes.length - 1]! ^= 0xff;
  writeFileSync(entry!, bytes);
  const reader = new PaidCache(directory);
  const value = await post(reader.fetch(upstream.fetch), '/embeddings', embeddings(['alpha']));
  expect(reader.corrupt).toBe(1);
  expect(upstream.requests).toHaveLength(2);
  expect(vectorsOf(value)).toEqual([vector(5).map(Math.fround)]);
  // The refetch replaced the entry.
  writeFileSync(entry!, readFileSync(entry!).subarray(0, 20));
  expect(new PaidCache(directory).readVector('qwen/qwen3-embedding-8b', null, 'alpha')).toBe(
    undefined,
  );
});

test('a disabled cache meters calls but stores nothing', async () => {
  const upstream = provider();
  const meter = new PaidCache(null);
  await post(meter.fetch(upstream.fetch), '/embeddings', embeddings(['alpha']));
  await post(meter.fetch(upstream.fetch), '/embeddings', embeddings(['alpha']));
  expect(upstream.requests).toHaveLength(2);
  expect(meter.stats.embedding).toMatchObject({ paid: 2, cached: 0, usd: 0.002 });
});

test('cache location and spending cap come from the environment', () => {
  expect(cacheDirectory({}, '/home/u', 'linux')).toBe('/home/u/.cache/iglo.memory');
  expect(cacheDirectory({}, '/Users/u', 'darwin')).toBe('/Users/u/Library/Caches/iglo.memory');
  expect(cacheDirectory({ XDG_CACHE_HOME: '/x' }, '/home/u', 'linux')).toBe('/x/iglo.memory');
  // Windows: the local application data folder, from the environment when set.
  expect(cacheDirectory({ LOCALAPPDATA: '/l' }, '/h', 'win32')).toBe('/l/iglo.memory');
  expect(cacheDirectory({}, '/h', 'win32')).toBe('/h/AppData/Local/iglo.memory');
  expect(cacheDirectory({ XDG_CACHE_HOME: 'relative' }, '/home/u', 'linux')).toBe(
    '/home/u/.cache/iglo.memory',
  );
  expect(cacheDirectory({ IGLO_MEMORY_CACHE_DIR: '/c', XDG_CACHE_HOME: '/x' }, '/h')).toBe('/c');
  expect(cacheDirectory({ IGLO_MEMORY_CACHE: 'off', IGLO_MEMORY_CACHE_DIR: '/c' }, '/h')).toBe(
    null,
  );
  for (const env of [{ IGLO_MEMORY_CACHE: 'no' }, { IGLO_MEMORY_CACHE_DIR: 'relative' }])
    expect(() => cacheDirectory(env, '/h')).toThrow(new AppError('SETTING_INVALID'));
  expect(prepareCap({})).toBe(1);
  expect(prepareCap({ IGLO_MEMORY_PREPARE_MAX_USD: '0.25' })).toBe(0.25);
  expect(prepareCap({ IGLO_MEMORY_PREPARE_MAX_USD: '0' })).toBe(0);
  for (const value of ['-1', 'abc', '1e3', 'Infinity'])
    expect(() => prepareCap({ IGLO_MEMORY_PREPARE_MAX_USD: value })).toThrow(
      new AppError('SETTING_INVALID'),
    );
});

test('lookup reports what a request would be served from the cache, without counting', async () => {
  const upstream = provider();
  const cache = new PaidCache(join(fixture(), 'cache'));
  const body = chat('p', 'q');
  expect(cache.lookup(`${BASE}/chat/completions`, body)).toBeUndefined();
  expect(cache.lookup(`${BASE}/embeddings`, embeddings(['alpha']))).toBeUndefined();
  await post(cache.fetch(upstream.fetch), '/chat/completions', body);
  await post(cache.fetch(upstream.fetch), '/embeddings', embeddings(['alpha']));
  expect(JSON.parse(cache.lookup(`${BASE}/chat/completions`, body)!).usage.cost).toBe(0.0002);
  expect(cache.lookup(`${BASE}/embeddings`, embeddings(['alpha']))).toBe('');
  expect(cache.lookup(`${BASE}/embeddings`, embeddings(['alpha', 'beta']))).toBeUndefined();
  expect(cache.stats.expansion.cached).toBe(0);
});
