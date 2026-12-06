import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '@/src/config';
import { buildIndex } from '@/src/build-index';
import { AppError } from '@/src/errors';
import { withIndexLock } from '@/src/lock';
import { prepare } from '@/src/prepare';
import { search, status } from '@/src/search';
import { activeProfile, layoutPath, profileShort, vectorKey, writeSkip } from '@/src/vectors';
import { scanSources } from '@/src/chunks';
import { cleanup, repository } from '@/test/helpers';
afterEach(cleanup);

// search and status take no lock (docs/decisions.md, "Search and status read
// without the lock"); prepare and gc still do.
const KEY = 'sk-or-FAKE';
const config: Config = {
  project: 'fixture',
  embedding: { model: 'openai/text-embedding-3-small' },
};
const quiet = { expansion: null, minimumScore: 0, abstention: null, judging: null } as const;
const reranking = async (_query: string, documents: string[]) =>
  documents.map((_, index) => ({ index, score: 0.9 - index / 100 }));
const stub = async (inputs: string[]) => inputs.map(() => [1, 0]);

function notes(files: Record<string, string>) {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(root, '.agent/knowledge', name), text);
  return root;
}
const profileFolder = (root: string) =>
  join(layoutPath(root), profileShort(activeProfile(config.embedding.model)));

test('search and status succeed, concurrently, while prepare holds the lock', async () => {
  const root = notes({ 'a.md': '# Deploy\nMerge, then tag the release.' });
  await prepare(root, config, stub, () => KEY);
  writeFileSync(join(root, '.agent/knowledge/b.md'), '# Rollback\nRevert the tag.');
  // A long prepare: it waits inside its embedding call, holding the lock.
  let release!: () => void;
  let entered!: () => void;
  const inside = new Promise<void>((done) => (entered = done));
  const running = prepare(
    root,
    config,
    async (inputs) => {
      entered();
      await new Promise<void>((done) => (release = done));
      return inputs.map(() => [1, 0]);
    },
    () => KEY,
  );
  await inside;
  // The lock is held: a writer would wait for it.
  expect(await withIndexLock(root, () => 'free', 50).catch((error: AppError) => error.code)).toBe(
    'INDEX_BUSY',
  );
  const searches = await Promise.all(
    ['tag the release', 'merge', 'deploy', 'revert'].map((query) =>
      search(root, config, query, stub, () => KEY, {
        ...quiet,
        reranking,
        autoEmbedCapUsd: 0,
      }),
    ),
  );
  for (const result of searches) expect(result.responseVersion).toBe(3);
  expect(searches[0]!.found).toBe(true);
  const described = await status(root, config, () => ({ source: 'missing' }));
  expect(described).toMatchObject({ documents: 2, stale: true, index: { vectors: 1 } });
  release();
  const prepared = await running;
  expect(prepared.embeddedVectors).toBeGreaterThan(0);
  expect((await status(root, config, () => ({ source: 'missing' }))).stale).toBe(false);
});

test('vector and skip files gc deletes while search reads them count as absent, never invalid', async () => {
  const root = notes({
    'a.md': '# Alpha\nThe first note.',
    'b.md': '# Beta\nThe second note.',
    'c.md': '# Gamma\nThe third note.',
  });
  await prepare(root, config, stub, () => KEY);
  // A skip marker for one more unit, so a vanishing .skip is covered too.
  const profile = activeProfile(config.embedding.model);
  writeFileSync(join(root, '.agent/knowledge/d.md'), '# Delta\nThe fourth note.');
  const delta = scanSources(root, config.project, config.embedding.model).chunks.find(
    (chunk) => chunk.source === '.agent/knowledge/d.md',
  )!;
  writeSkip(root, profile, vectorKey(profile, delta.chunkHash), 'input_too_large');
  const folder = profileFolder(root);
  const buckets = readdirSync(folder).filter((name) => /^[a-f0-9]{2}$/.test(name));
  expect(buckets.length).toBeGreaterThan(1);
  let first = true;
  const built = buildIndex(root, config, {
    listed: (bucket) => {
      // After the first bucket is listed: its files vanish, and so does every
      // other bucket folder, as if gc ran in between.
      for (const name of readdirSync(join(folder, bucket))) unlinkSync(join(folder, bucket, name));
      if (first)
        for (const other of buckets)
          if (other !== bucket) rmSync(join(folder, other), { recursive: true });
      first = false;
    },
  });
  expect(built.stats.invalid).toEqual([]);
  expect(built.stats.vectors).toBe(0);
  // Every unit is unembedded, the skipped one included: its marker is gone.
  expect(built.stats.skipped).toBe(0);
  expect(built.index.documents).toBe(4);
});

test('a search with no vector at all sends no embedding request: lexical only', async () => {
  const root = notes({ 'a.md': '# Deploy\nMerge, then tag the release.' });
  let calls = 0;
  const counting = async (inputs: string[]) => {
    calls++;
    return inputs.map(() => [1, 0]);
  };
  // Never prepared, and auto-embed is off.
  const lexical = await search(root, config, 'tag the release', counting, () => KEY, {
    ...quiet,
    reranking,
    autoEmbedCapUsd: 0,
  });
  expect(calls).toBe(0);
  expect(lexical).toMatchObject({ found: true, stale: true, index: { vectors: 0 } });
  expect(lexical.results[0]!.source).toBe('.agent/knowledge/a.md');
  // When auto-embed adds vectors, the question is embedded to compare with them.
  const filled = await search(root, config, 'tag the release', counting, () => KEY, {
    ...quiet,
    reranking,
    autoEmbedCapUsd: 1,
  });
  expect(filled.index.autoEmbedded).toBeGreaterThan(0);
  expect(calls).toBe(2);
});
