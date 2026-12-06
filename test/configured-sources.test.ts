import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Config } from '@/src/config';
import { AppError, describeError } from '@/src/errors';
import { get } from '@/src/get';
import { prepare } from '@/src/prepare';
import { gc, search, status } from '@/src/search';
import { activeProfile, layoutPath, markerName, profileShort } from '@/src/vectors';
import { walkSources } from '@/src/chunks';
import { cleanup, cli, fixture, repository } from '@/test/helpers';
afterEach(cleanup);

// `sources` in .agent/memory.json (src/config.ts): the folders indexed instead
// of .agent/knowledge and .agent/decisions.
const KEY = 'sk-or-FAKE';
const config: Config = {
  project: 'fixture',
  embedding: { model: 'openai/text-embedding-3-small' },
  sources: ['docs', 'notes/adr'],
};
const quiet = { expansion: null, minimumScore: 0, abstention: null, judging: null } as const;
const reranking = async (_query: string, documents: string[]) =>
  documents.map((_, index) => ({ index, score: 0.9 - index / 100 }));
const stub = async (inputs: string[]) => inputs.map(() => [1, 0]);
const options = { ...quiet, reranking, autoEmbedCapUsd: 0 };

function setup(files: Record<string, string>) {
  const root = repository();
  mkdirSync(join(root, '.agent'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const failure = async (operation: () => unknown) => {
  try {
    await operation();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return describeError(error);
  }
  throw new Error('expected a failure');
};

test('configured sources: prepare, search (with --path), get, status and gc', async () => {
  const root = setup({
    'docs/deploy.md': '# Deploy\nMerge, then tag the release.',
    'notes/adr/0001-tags.md': '# Tags\nWe tag every release with its version.',
    // Not a configured source: never indexed.
    '.agent/knowledge/old.md': '# Old\nTag the release on Fridays.',
    'README.md': '# Readme\nTag the release.',
  });
  const prepared = await prepare(root, config, stub, () => KEY);
  expect(prepared.documents).toBe(2);
  // One root marker per configured root, by its path's hash.
  const roots = join(
    layoutPath(root),
    profileShort(activeProfile(config.embedding.model)),
    'roots',
  );
  expect(readdirSync(roots).sort()).toEqual([markerName('docs'), markerName('notes/adr')].sort());
  expect(markerName('docs')).toMatch(/^source-[a-f0-9]{16}$/);
  expect(markerName('.agent/knowledge')).toBe('knowledge');
  const found = await search(root, config, 'tag the release', stub, () => KEY, options);
  expect(found.found).toBe(true);
  expect(new Set(found.results.map((result) => result.source))).toEqual(
    new Set(['docs/deploy.md', 'notes/adr/0001-tags.md']),
  );
  const scoped = await search(root, config, 'tag the release', stub, () => KEY, {
    ...options,
    paths: ['notes/adr'],
  });
  expect(scoped.results.map((result) => result.source)).toEqual(['notes/adr/0001-tags.md']);
  expect(
    (
      await failure(() =>
        search(root, config, 'tag', stub, () => KEY, { ...options, paths: ['.agent/knowledge'] }),
      )
    ).code,
  ).toBe('PATH_NOT_FOUND');
  const passage = get(root, config, [scoped.results[0]!.passageId]).passages[0]!;
  expect(passage.source).toBe('notes/adr/0001-tags.md');
  expect(await status(root, config, () => ({ source: 'missing' }))).toMatchObject({
    documents: 2,
    stale: false,
  });
  expect((await gc(root, config)).removed).toBe(0);
  // A root that held notes goes missing: SOURCE_MISSING names it, nothing is deleted.
  renameSync(join(root, 'notes'), join(fixture(), 'moved'));
  for (const operation of [() => prepare(root, config, stub, () => KEY), () => gc(root, config)])
    expect(await failure(operation)).toMatchObject({
      code: 'SOURCE_MISSING',
      paths: ['notes/adr'],
    });
  expect((await status(root, config, () => ({ source: 'missing' }))).index.vectors).toBe(1);
  // Recreated empty: its notes were removed on purpose, so prepare and gc proceed.
  mkdirSync(join(root, 'notes/adr'), { recursive: true });
  expect((await prepare(root, config, stub, () => KEY)).documents).toBe(1);
  expect(readdirSync(roots)).toEqual([markerName('docs')]);
});

test('a missing configured root that never held notes is just empty', async () => {
  const root = setup({ 'docs/a.md': '# A\nAlpha.' });
  const prepared = await prepare(root, config, stub, () => KEY);
  expect(prepared.documents).toBe(1);
  expect((await gc(root, config)).removed).toBe(0);
});

test('without sources the default roots are indexed, with their v0.2.0 markers', async () => {
  const { sources: _, ...defaults } = config;
  const root = setup({
    '.agent/knowledge/a.md': '# A\nAlpha.',
    '.agent/decisions/b.md': '# B\nBeta.',
    'docs/c.md': '# C\nGamma.',
  });
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(defaults));
  expect((await prepare(root, defaults, stub, () => KEY)).documents).toBe(2);
  const roots = join(
    layoutPath(root),
    profileShort(activeProfile(config.embedding.model)),
    'roots',
  );
  expect(readdirSync(roots).sort()).toEqual(['decisions', 'knowledge']);
});

test('a symlink on the way to a configured root is SOURCE_INVALID, named once', async () => {
  const root = setup({ 'docs/a.md': '# A\nAlpha.' });
  const outside = fixture();
  mkdirSync(join(outside, 'adr'));
  writeFileSync(join(outside, 'adr/secret.md'), '# Secret\nNever read.');
  symlinkSync(outside, join(root, 'notes'));
  expect(
    await failure(() => prepare(root, { ...config, sources: ['docs', 'notes/adr'] }, stub)),
  ).toMatchObject({
    code: 'SOURCE_INVALID',
    files: [{ path: 'notes', reason: 'symlink' }],
    fileCount: 1,
  });
});

test('the CLI reads sources from .agent/memory.json and rejects invalid ones', async () => {
  const root = setup({ 'docs/a.md': '# A\nAlpha.' });
  const result = await cli(root, fixture(), ['status']);
  expect(result.exit).toBe(0);
  expect(result.value.documents).toBe(1);
  writeFileSync(
    join(root, '.agent/memory.json'),
    JSON.stringify({ ...config, sources: ['docs', 'docs/sub'] }),
  );
  const invalid = await cli(root, fixture(), ['status']);
  expect(invalid.value.error.code).toBe('CONFIG_INVALID');
  expect(existsSync(join(root, '.agent/memory-vectors'))).toBe(false);
});

test('interleaved and nested sources are walked in their order, every folder closed', () => {
  const root = setup({
    '.agent/knowledge/a.md': '# A\nAlpha.',
    'docs/guide/b.md': '# B\nBeta.',
    '.agent/decisions/c.md': '# C\nGamma.',
    'docs/api/d.md': '# D\nDelta.',
  });
  const sources = ['.agent/knowledge', 'docs/guide', '.agent/decisions', 'missing/x', 'docs/api'];
  const open = () => (process.platform === 'linux' ? readdirSync('/proc/self/fd').length : 0);
  const before = open();
  const visited: string[] = [];
  const missing = walkSources(root, (source) => visited.push(source), {}, sources);
  expect(visited).toEqual([
    '.agent/knowledge/a.md',
    'docs/guide/b.md',
    '.agent/decisions/c.md',
    'docs/api/d.md',
  ]);
  expect(missing).toEqual(['missing/x']);
  // A leak would add descriptors; another test's may close meanwhile.
  expect(open()).toBeLessThanOrEqual(before);
  // The path walk (macOS, no /proc) visits the same notes.
  const byPath: string[] = [];
  walkSources(root, (source) => byPath.push(source), { proc: undefined }, sources);
  expect(byPath).toEqual(visited);
});
