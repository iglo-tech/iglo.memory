import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formattedInput } from '@/src/chunks';
import { readConfig } from '@/src/config';
import { AppError } from '@/src/errors';
import { PaidCache } from '@/src/paid-cache';
import { prepare } from '@/src/prepare';
import { buildIndex } from '@/src/build-index';
import { status } from '@/src/search';
import { budgetFor } from '@/src/token-budget';
import { cleanup, fixture, repository } from '@/test/helpers';

afterEach(cleanup);

/** Every file of the committed store, by path under .agent/memory-vectors. */
function storeFiles(root: string, suffix = '') {
  try {
    return (readdirSync(join(root, '.agent/memory-vectors'), { recursive: true }) as string[])
      .filter((path) => path.endsWith(suffix) && /\.(f32|skip)$/.test(path))
      .sort();
  } catch {
    return [];
  }
}

function project(files: Record<string, string>) {
  const root = repository();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, '.agent/knowledge', path, '..'), { recursive: true });
    writeFileSync(join(root, '.agent/knowledge', path), text);
  }
  writeFileSync(
    join(root, '.agent/memory.json'),
    JSON.stringify({ project: 'cost', embedding: { model: 'qwen/qwen3-embedding-8b' } }),
  );
  return root;
}
const sections = (name: string, count: number) =>
  `# ${name}\n\n` +
  Array.from({ length: count }, (_, i) => `## ${name} ${i}\n\nFact ${i} about ${name}.\n`).join(
    '\n',
  );
const FILES = { 'a.md': sections('alpha', 30), 'b.md': sections('beta', 20) };

const vector = (text: string) =>
  Array.from({ length: 4096 }, (_, i) => ((text.length * 31 + i) % 97) / 97 + 0.01);
/** Embedding stub: records every input it is sent; `fail` may refuse a request. */
function provider(fail?: (inputs: string[], call: number) => number | undefined) {
  const sent: string[][] = [];
  const request = async (_url: RequestInfo | URL, init?: RequestInit) => {
    const input = JSON.parse(String(init?.body)).input as string[];
    sent.push(input);
    const status = fail?.(input, sent.length);
    if (status) return new Response('{"error":{}}', { status });
    return Response.json({
      data: input.map((text, index) => ({ index, embedding: vector(text) })),
      usage: { cost: input.length * 1e-6 },
    });
  };
  return {
    sent,
    inputs: () => sent.flat(),
    fetch: Object.assign(request, { preconnect: fetch.preconnect }),
  };
}
const run = (root: string, cache: PaidCache, request: typeof fetch, capUsd = 1) =>
  prepare(root, readConfig(root), undefined, () => 'key', undefined, {
    cache,
    fetch: request,
    capUsd,
  });

test('preflight rejects an over-cap prepare before any request or credential', async () => {
  const root = project(FILES);
  const upstream = provider();
  let asked = false;
  const failure = await prepare(
    root,
    readConfig(root),
    undefined,
    () => {
      asked = true;
      return 'key';
    },
    undefined,
    { cache: new PaidCache(join(fixture(), 'cache')), fetch: upstream.fetch, capUsd: 0 },
  ).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AppError);
  expect((failure as AppError).code).toBe('COST_CAP_EXCEEDED');
  expect((failure as AppError).details).toMatchObject({ capUsd: 0, inputs: 52 });
  expect(upstream.sent).toHaveLength(0);
  expect(asked).toBe(false);
  expect(storeFiles(root)).toEqual([]);
});

test('fresh storage reuses cached vectors, and an edit re-pays only its own passages', async () => {
  const directory = join(fixture(), 'cache');
  const upstream = provider();
  const first = await run(project(FILES), new PaidCache(directory), upstream.fetch);
  expect(first).toMatchObject({ chunks: 52, embeddedVectors: 52, cachedVectors: 0 });
  expect(first.cost).toMatchObject({ spentUsd: 0.000052, requests: 2, unknownCostRequests: 0 });
  expect(upstream.inputs()).toHaveLength(52);
  // A second worktree without the committed store: nothing is paid again.
  const second = await run(project(FILES), new PaidCache(directory), upstream.fetch);
  expect(second).toMatchObject({ embeddedVectors: 0, cachedVectors: 52 });
  expect(second.cost).toMatchObject({ estimatedUsd: 0, spentUsd: 0, requests: 0 });
  expect(upstream.inputs()).toHaveLength(52);
  // Change one section of one document.
  const edited = { ...FILES, 'b.md': FILES['b.md'].replace('Fact 7 about beta.', 'Changed.') };
  const root = project(edited);
  const third = await run(root, new PaidCache(directory), upstream.fetch);
  expect(third).toMatchObject({ embeddedVectors: 1, cachedVectors: 51 });
  const changed = buildIndex(root, readConfig(root)).index.chunks.filter((chunk) =>
    chunk.text.includes('Changed.'),
  );
  expect(upstream.sent.at(-1)).toEqual([formattedInput('cost', changed[0]!)]);
});

test('an aborted prepare resumes in fresh storage without paying twice', async () => {
  const directory = join(fixture(), 'cache');
  // The second request fails for good (401 is not an input rejection).
  const failing = provider((_inputs, call) => (call === 2 ? 401 : undefined));
  const failure = await run(project(FILES), new PaidCache(directory), failing.fetch).catch(
    (error: unknown) => error,
  );
  expect((failure as AppError).code).toBe('API_KEY_REJECTED');
  expect(failing.sent.map((inputs) => inputs.length)).toEqual([32, 20]);
  const resumed = provider();
  const result = await run(project(FILES), new PaidCache(directory), resumed.fetch);
  expect(result).toMatchObject({ chunks: 52, cachedVectors: 32, embeddedVectors: 20 });
  // Only the 20 inputs whose request failed are sent again.
  expect(resumed.inputs().toSorted()).toEqual(failing.sent[1]!.toSorted());
});

test('a document the provider rejects is skipped, reported and marked; the rest are written', async () => {
  const files = { ...FILES, 'bad.md': '# Bad\n\nPOISON passage.\n' };
  const upstream = provider((inputs) =>
    inputs.some((input) => input.includes('POISON')) ? 400 : undefined,
  );
  const root = project(files);
  const result = await run(root, new PaidCache(join(fixture(), 'cache')), upstream.fetch);
  expect(result.skippedDocuments).toEqual([
    { source: '.agent/knowledge/bad.md', reason: 'provider_rejected' },
  ]);
  expect(result).toMatchObject({ documents: 2, chunks: 52, embeddedVectors: 52, written: 52 });
  const index = buildIndex(root, readConfig(root)).index;
  expect(index.sources.map((source) => source.source)).toEqual([
    '.agent/knowledge/a.md',
    '.agent/knowledge/b.md',
  ]);
  // The rejected passage has a skip marker with its reason, in a fixed form.
  const skips = storeFiles(root, '.skip');
  expect(skips).toHaveLength(1);
  expect(readFileSync(join(root, '.agent/memory-vectors', skips[0]!), 'utf8')).toBe(
    'provider_rejected\n',
  );
  // status reports it, and the index is not stale for it.
  expect(await status(root, readConfig(root), () => ({ source: 'missing' }))).toMatchObject({
    stale: false,
    index: { unembedded: 0, skipped: 1 },
    skippedDocuments: [{ source: '.agent/knowledge/bad.md', reason: 'provider_rejected' }],
  });
  // Another prepare honors the marker: nothing is sent, the document stays skipped.
  const again = provider(() => 400);
  const rerun = await run(root, new PaidCache(join(fixture(), 'cache')), again.fetch);
  expect(again.sent).toHaveLength(0);
  expect(rerun).toMatchObject({ embeddedVectors: 0, written: 0, removed: 0 });
  expect(rerun.skippedDocuments).toEqual(result.skippedDocuments);
  expect(storeFiles(root, '.skip')).toEqual(skips);
});

test('a provider that rejects everything fails prepare, deletes nothing and marks nothing', async () => {
  const root = project(FILES);
  const cache = new PaidCache(join(fixture(), 'cache'));
  await run(root, cache, provider().fetch);
  const before = storeFiles(root);
  writeFileSync(join(root, '.agent/knowledge/a.md'), sections('gamma', 30));
  writeFileSync(join(root, '.agent/knowledge/c.md'), '# Single\n\nOne passage.\n');
  // A model or request problem looks like invalid input; nothing is ever accepted.
  const upstream = provider(() => 400);
  const error = await run(root, cache, upstream.fetch).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).code).toBe('EMBEDDING_FAILED');
  expect(storeFiles(root)).toEqual(before);
  // Isolation stops after three rejected inputs instead of bisecting every batch.
  expect(upstream.sent.filter((batch) => batch.length === 1)).toHaveLength(3);
});

test('a lone rejected input cannot be told from a provider failure', async () => {
  const root = project({ 'only.md': '# Only\n\nPOISON passage.\n' });
  const error = await run(
    root,
    new PaidCache(join(fixture(), 'cache')),
    provider(() => 400).fetch,
  ).catch((e: unknown) => e);
  expect((error as AppError).code).toBe('EMBEDDING_FAILED');
  // The error names the file to fix.
  expect((error as AppError).details).toEqual({
    stage: 'embedding',
    reason: 'provider_rejected',
    sources: ['.agent/knowledge/only.md'],
  });
  expect(storeFiles(root)).toEqual([]);
});

test('an oversized document is split into passages that each fit the model', async () => {
  const long = '# Long\n\n' + 'Word after word, the paragraph never ends. '.repeat(6000);
  const root = project({ 'long.md': long });
  const upstream = provider();
  const result = await run(root, new PaidCache(join(fixture(), 'cache')), upstream.fetch);
  const budget = budgetFor();
  expect(budget.count(long)).toBeGreaterThan(budget.limit * 4);
  expect(result.skippedDocuments).toEqual([]);
  expect(result.chunks).toBeGreaterThan(4);
  for (const input of upstream.inputs())
    expect(budget.count(input)).toBeLessThanOrEqual(budget.limit);
});
