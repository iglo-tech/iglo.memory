import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '@/src/config';
import { AppError } from '@/src/errors';
import { withIndexLock } from '@/src/lock';
import { prepare } from '@/src/prepare';
import { search } from '@/src/search';
import { indexPath } from '@/src/store';
import { cleanup, repository } from '@/test/helpers';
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

test('an empty index aborts the early request and needs no credential', async () => {
  const root = await prepared({});
  const { calls, embedding } = recorder();
  const result = await search(root, config, 'merge', embedding, () => 'key', options);
  expect(result).toMatchObject({ found: false, reason: 'empty_index' });
  expect(calls[0]!.signal?.aborted).toBe(true);
  const noKey = () => {
    throw new AppError('API_KEY_MISSING');
  };
  expect(await search(root, config, 'merge', embedding, noKey, options)).toMatchObject({
    reason: 'empty_index',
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
