// check.sh: serial
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '@/src/config';
import { AppError } from '@/src/errors';
import { withIndexLock } from '@/src/lock';
import { prepare } from '@/src/prepare';
import { search } from '@/src/search';
import { indexPath } from '@/src/store';
import { cleanup, repository, schema3Index } from '@/test/helpers';
afterEach(cleanup);

const config: Config = {
  project: 'fixture',
  embedding: { model: 'openai/text-embedding-3-small' },
};
const options = {
  expansion: null,
  reranking: async (_query: string, documents: string[]) =>
    documents.map((_, index) => ({ index, score: 1 })),
  minimumScore: 0,
  abstention: null,
  judging: null,
};
async function prepared(notes: Record<string, string> = { 'a.md': '# Deploy\nMerge, then tag.' }) {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  for (const [name, text] of Object.entries(notes))
    writeFileSync(join(root, '.agent/knowledge', name), text);
  await prepare(
    root,
    config,
    async (inputs) => inputs.map(() => [1, 0]),
    () => 'key',
  );
  return root;
}
/** An embedding stub that records each call and its transport signal. */
function recorder(vector = [1, 0]) {
  const calls: { inputs: string[]; dimensions: number | undefined; signal?: AbortSignal }[] = [];
  const embedding = async (
    inputs: string[],
    _model: string,
    _key: string,
    dimensions?: number,
    _request?: typeof fetch,
    _sleep?: unknown,
    transport?: { signal?: AbortSignal },
  ) => {
    calls.push({ inputs, dimensions, signal: transport?.signal });
    return [vector];
  };
  return { calls, embedding };
}

test('the query embedding starts before the index loads', async () => {
  const root = await prepared();
  const { calls, embedding } = recorder();
  // Another process is publishing: search waits for the lock with its request out.
  let release!: () => void;
  const holding = withIndexLock(root, () => new Promise<void>((done) => (release = done)));
  const searching = search(root, config, 'merge', embedding, () => 'key', options);
  await Bun.sleep(50);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.inputs).toEqual(['merge']);
  // The snapshot is not loaded yet: its dimensions are checked on the answer.
  expect(calls[0]!.dimensions).toBeUndefined();
  release();
  await holding;
  const result = await searching;
  expect(result.found).toBe(true);
  expect(calls).toHaveLength(1);
});

test('index errors still come first, and stop the early request', async () => {
  const root = await prepared();
  const { calls, embedding } = recorder();
  writeFileSync(join(indexPath(root), 'snapshot.json'), '{');
  await expect(search(root, config, 'merge', embedding, () => 'key', options)).rejects.toThrow(
    'index is invalid',
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]!.signal?.aborted).toBe(true);
  // Without a snapshot nothing is sent.
  rmSync(join(indexPath(root), 'snapshot.json'));
  await expect(
    search(root, config, 'merge', embedding, () => 'key', options),
  ).rejects.toMatchObject({ code: 'INDEX_NOT_READY' });
  expect(calls).toHaveLength(1);
  // Nor with a query or credential problem, which is reported after the index's.
  const noKey = () => {
    throw new AppError('API_KEY_MISSING');
  };
  await expect(search(root, config, 'merge', embedding, noKey, options)).rejects.toMatchObject({
    code: 'INDEX_NOT_READY',
  });
  const ready = await prepared();
  await expect(search(ready, config, 'merge', embedding, noKey, options)).rejects.toMatchObject({
    code: 'API_KEY_MISSING',
  });
  await expect(search(ready, config, ' ', embedding, () => 'key', options)).rejects.toMatchObject({
    code: 'QUERY_TOO_LARGE',
  });
  expect(calls).toHaveLength(1);
});

test('an empty index sends nothing and needs no credential', async () => {
  const root = await prepared({});
  const { calls, embedding } = recorder();
  const result = await search(root, config, 'merge', embedding, () => 'key', options);
  expect(result).toMatchObject({ found: false, reason: 'empty_index' });
  expect(calls).toHaveLength(0);
  const noKey = () => {
    throw new AppError('API_KEY_MISSING');
  };
  expect(await search(root, config, 'merge', embedding, noKey, options)).toMatchObject({
    reason: 'empty_index',
  });
  // The schema-3 layout has no pack: nothing is sent before INDEX_INCOMPATIBLE.
  const older = await prepared();
  schema3Index(older, config);
  await expect(
    search(older, config, 'merge', embedding, () => 'key', options),
  ).rejects.toMatchObject({ code: 'INDEX_INCOMPATIBLE' });
  expect(calls).toHaveLength(0);
});

test('a request aborted by an empty index is counted in cost', async () => {
  const root = await prepared({});
  // A stale nonempty pack left beside the empty snapshot starts the request.
  writeFileSync(join(indexPath(root), 'vectors-0123456789abcdef.pack'), new Uint8Array(8));
  let sent = 0;
  const hanging = ((_url: unknown, init?: RequestInit) => {
    sent++;
    return new Promise<Response>((_, reject) =>
      init?.signal?.addEventListener('abort', () =>
        reject(new DOMException('aborted', 'AbortError')),
      ),
    );
  }) as typeof fetch;
  const result = await search(root, config, 'merge', undefined, () => 'key', {
    ...options,
    fetch: hanging,
  });
  expect(result).toMatchObject({ found: false, reason: 'empty_index' });
  expect(sent).toBe(1);
  expect(result.cost).toMatchObject({
    spentUsd: 0,
    unknownCostRequests: 1,
    calls: { embedding: { paid: 1, requests: 1 } },
  });
});

test('a query vector of the wrong length fails as an invalid response', async () => {
  const root = await prepared();
  const { embedding } = recorder([1, 0, 0]);
  await expect(
    search(root, config, 'merge', embedding, () => 'key', options),
  ).rejects.toMatchObject({
    code: 'EMBEDDING_FAILED',
    details: { stage: 'embedding', reason: 'invalid_response' },
  });
});
