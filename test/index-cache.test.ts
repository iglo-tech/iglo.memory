import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { buildIndex, type Built } from '@/src/build-index';
import type { Config } from '@/src/config';
import { indexCacheCounts, indexCacheDirectory, stampClock } from '@/src/index-cache';
import { cacheDirectory } from '@/src/paid-cache';
import { racyAfterNow } from '@/src/chunks';
import { prepare } from '@/src/prepare';
import { search, status } from '@/src/search';
import { activeProfile, profileShort } from '@/src/vectors';
import { cleanup, cli, fixture, repository } from '@/test/helpers';

const config: Config = {
  project: 'fixture',
  embedding: { model: 'openai/text-embedding-3-small' },
};
const options = {
  expansion: null,
  reranking: async (_query: string, documents: string[]) =>
    documents.map((_, index) => ({ index, score: 1 - index / 100 })),
  minimumScore: 0,
  abstention: null,
  judging: null,
};
const embedding = async (inputs: string[]) =>
  inputs.map((input) => (input.includes('Cookies') ? [0, 1, 0.5] : [1, 0, 0.25]));
// Files prepare just wrote would be too recent for a stamp: every test treats
// them as old enough, except the racy test, which treats them as just written.
beforeEach(() => {
  stampClock.racyAfter = () => 2n ** 63n;
});
afterEach(() => {
  stampClock.racyAfter = racyAfterNow;
  cleanup();
});

async function setup() {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge/area'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  writeFileSync(
    join(root, '.agent/knowledge/auth.md'),
    '# Tokens\nRotate the refresh token.\n\n# Cookies\nStore cookies securely.\n',
  );
  writeFileSync(
    join(root, '.agent/knowledge/area/lists.md'),
    '# Steps\n\n- first: back up the database\n- second: rotate the keys\n- third: deploy\n',
  );
  writeFileSync(join(root, '.agent/decisions/adr.md'), '# Decision\nUse committed vectors.\n');
  await prepare(root, config, embedding, () => 'dummy');
  return root;
}
const profileFolder = (root: string) =>
  join(root, '.agent/memory-vectors/v1', profileShort(activeProfile(config.embedding.model)));
/** Every vector file and skip marker in the store, relative to the profile folder. */
const storeFiles = (root: string) =>
  (readdirSync(profileFolder(root), { recursive: true }) as string[])
    .filter((name) => /\.(f32|skip)$/.test(name))
    .sort();
const entries = (cache: string) => {
  const folder = join(cache, 'v1/entries');
  return existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith('.idx')) : [];
};
/** The build without its time. */
const timeless = (built: Built) => ({ ...built, stats: { ...built.stats, buildMs: 0 } });
/** Builds through the cache and checks the result against an uncached build. */
function cachedBuild(root: string, cache: string, cfg = config) {
  const before = { ...indexCacheCounts };
  const built = buildIndex(root, cfg, { cacheDirectory: cache });
  expect(timeless(built)).toStrictEqual(timeless(buildIndex(root, cfg)));
  return {
    built,
    hit: indexCacheCounts.hits > before.hits,
    verified: indexCacheCounts.verified > before.verified,
    saved: indexCacheCounts.saved > before.saved,
  };
}

test('a hit equals an uncached build; another worktree with the same content shares the entry', async () => {
  const root = await setup();
  const cache = fixture();
  expect(cachedBuild(root, cache)).toMatchObject({ hit: false, saved: true });
  expect(cachedBuild(root, cache)).toMatchObject({ hit: true, verified: false, saved: false });
  expect(entries(cache)).toHaveLength(1);
  // A second worktree: same notes and store under another path, new file times and inodes.
  const other = fixture();
  cpSync(root, other, { recursive: true });
  expect(cachedBuild(other, cache)).toMatchObject({ hit: true, verified: true, saved: false });
  expect(cachedBuild(other, cache)).toMatchObject({ hit: true, verified: false });
  expect(cachedBuild(root, cache)).toMatchObject({ hit: true, verified: false });
  expect(entries(cache)).toHaveLength(1);
  // Private: the folders and files are the user's alone.
  if (process.platform !== 'win32') {
    for (const folder of ['v1', 'v1/entries', 'v1/stamps'])
      expect(statSync(join(cache, folder)).mode & 0o777).toBe(0o700);
    for (const name of entries(cache))
      expect(statSync(join(cache, 'v1/entries', name)).mode & 0o777).toBe(0o600);
    for (const name of readdirSync(join(cache, 'v1/stamps')))
      expect(statSync(join(cache, 'v1/stamps', name)).mode & 0o777).toBe(0o600);
  }
});

test('search and status give the same output with and without the cache', async () => {
  const root = await setup();
  // A unit without a vector, so `pending` and `unembedded` are not empty.
  writeFileSync(join(root, '.agent/knowledge/new.md'), '# New\nA note prepare has not seen.\n');
  const cache = fixture();
  const query = async (inputs: string[]) => inputs.map(() => [1, 0, 0.25]);
  const run = async (indexCache: string | null) => {
    const result = await search(root, config, 'refresh token', query, () => 'dummy', {
      ...options,
      autoEmbedCapUsd: 0,
      indexCache,
    });
    const described = await status(root, config, () => ({}) as never, indexCache);
    return JSON.parse(
      JSON.stringify({ result, described }, (key, value) => (key === 'buildMs' ? 0 : value)),
    );
  };
  const uncached = await run(null);
  expect(uncached.result.index).toMatchObject({ unembedded: 1 });
  expect(uncached.result.results.length).toBeGreaterThan(0);
  expect(await run(cache)).toEqual(uncached);
  const hits = indexCacheCounts.hits;
  expect(await run(cache)).toEqual(uncached);
  expect(indexCacheCounts.hits).toBe(hits + 2);
});

test('any change to the notes, the config or the store is a new entry', async () => {
  const root = await setup();
  const cache = fixture();
  expect(cachedBuild(root, cache).saved).toBe(true);
  const auth = join(root, '.agent/knowledge/auth.md');
  const text = readFileSync(auth, 'utf8');
  // A vector of a note no change below touches.
  const kept = buildIndex(root, config).index.chunks.find((chunk) =>
    chunk.source.endsWith('lists.md'),
  )!;
  const deleted = storeFiles(root).find((file) =>
    file.startsWith(`${kept.vector.slice(0, 2)}/${kept.vector}.`),
  )!;
  const marker = join(profileFolder(root), deleted.slice(0, 67) + '.skip');
  // Each change, and whether its content was cached before: undoing a change
  // is the content of an earlier entry again.
  const changes: [string, () => void, boolean][] = [
    ['one byte of a note', () => writeFileSync(auth, text.replace('refresh', 'refresH')), false],
    ['a new note', () => writeFileSync(join(root, '.agent/decisions/b.md'), '# B\nMore.\n'), false],
    ['a deleted note', () => rmSync(join(root, '.agent/decisions/adr.md')), false],
    ['a vector file deleted', () => rmSync(join(profileFolder(root), deleted)), false],
    ['a skip marker added', () => writeFileSync(marker, 'input_too_large\n'), false],
    ['the skip marker deleted', () => rmSync(marker), true],
  ];
  for (const [what, change, cached] of changes) {
    change();
    const outcome = cachedBuild(root, cache);
    expect({ what, hit: outcome.hit, saved: outcome.saved }).toEqual({
      what,
      hit: cached,
      saved: !cached,
    });
    expect({ what, hit: cachedBuild(root, cache).hit }).toEqual({ what, hit: true });
  }
  expect(cachedBuild(root, cache).built.stats.unembedded).toBeGreaterThan(0);
  writeFileSync(marker, 'input_too_large\n');
  expect(cachedBuild(root, cache)).toMatchObject({ hit: true });
  expect(buildIndex(root, config, { cacheDirectory: cache }).skippedDocuments).toHaveLength(1);
  // The config: another project name changes every embedded input.
  const renamed = { ...config, project: 'renamed' };
  expect(cachedBuild(root, cache, renamed)).toMatchObject({ hit: false, saved: true });
  expect(cachedBuild(root, cache, renamed).hit).toBe(true);
});

test('a vector file damaged in place, keeping its name and size, is never served from the cache', async () => {
  const root = await setup();
  const cache = fixture();
  cachedBuild(root, cache);
  const name = storeFiles(root).find((file) => file.endsWith('.f32'))!;
  const path = join(profileFolder(root), name);
  const bytes = readFileSync(path);
  bytes[0] = bytes[0]! ^ 0xff;
  writeFileSync(path, bytes);
  const damaged = cachedBuild(root, cache);
  expect(damaged).toMatchObject({ hit: false, saved: false });
  expect(damaged.built.stats.invalid).toEqual([expect.stringContaining(name)]);
  // A worktree whose copy is intact still uses the entry, and the damaged one never does.
  const intact = fixture();
  cpSync(root, intact, { recursive: true });
  bytes[0] = bytes[0]! ^ 0xff;
  writeFileSync(join(profileFolder(intact), name), bytes);
  expect(cachedBuild(intact, cache)).toMatchObject({ hit: true, verified: true });
  expect(cachedBuild(root, cache)).toMatchObject({ hit: false });
});

test('a damaged, truncated or foreign entry falls back to a build and is replaced', async () => {
  const root = await setup();
  const cache = fixture();
  cachedBuild(root, cache);
  const path = join(cache, 'v1/entries', entries(cache)[0]!);
  const damage: (() => void)[] = [
    () => truncateSync(path, statSync(path).size - 1),
    () => truncateSync(path, 10),
    () => {
      const bytes = readFileSync(path);
      bytes[bytes.length >> 1] = bytes[bytes.length >> 1]! ^ 0x01;
      writeFileSync(path, bytes);
    },
    () => writeFileSync(path, 'not an entry'),
    () => {
      rmSync(path);
      mkdirSync(path);
    },
  ];
  for (const [at, harm] of damage.entries()) {
    harm();
    expect({ at, ...cachedBuild(root, cache) }).toMatchObject({ at, hit: false });
    if (statSync(path).isDirectory()) rmSync(path, { recursive: true });
    cachedBuild(root, cache);
    expect({ at, hit: cachedBuild(root, cache).hit }).toEqual({ at, hit: true });
  }
  // A cache folder that cannot be written: the build still succeeds.
  const blocked = join(fixture(), 'file');
  writeFileSync(blocked, '');
  expect(cachedBuild(root, blocked)).toMatchObject({ hit: false, saved: false });
});

test('IGLO_MEMORY_CACHE=off disables the index cache and IGLO_MEMORY_CACHE_DIR moves it', async () => {
  expect(indexCacheDirectory({ IGLO_MEMORY_CACHE: 'off', IGLO_MEMORY_CACHE_DIR: '/c' })).toBeNull();
  expect(indexCacheDirectory({ IGLO_MEMORY_CACHE_DIR: '/c' })).toBe('/c/index');
  expect(indexCacheDirectory({ XDG_CACHE_HOME: '/x' })).toBe('/x/iglo.memory/index');
  // An invalid setting turns the index cache off rather than failing `status`.
  expect(indexCacheDirectory({ IGLO_MEMORY_CACHE: 'maybe' })).toBeNull();
  const root = await setup();
  const home = fixture();
  const moved = join(fixture(), 'moved');
  // Where the CLI puts the cache by default for this HOME on this platform.
  const defaultCache = cacheDirectory({}, home)!;
  const off = await cli(root, home, ['status'], undefined, { IGLO_MEMORY_CACHE: 'off' });
  expect(off.exit).toBe(0);
  expect(existsSync(defaultCache)).toBe(false);
  const first = await cli(root, home, ['status'], undefined, { IGLO_MEMORY_CACHE_DIR: moved });
  expect(first.exit).toBe(0);
  expect(entries(join(moved, 'index'))).toHaveLength(1);
  expect(existsSync(defaultCache)).toBe(false);
  // The default location: the user cache folder under HOME.
  const second = await cli(root, home, ['status']);
  expect(entries(join(defaultCache, 'index'))).toHaveLength(1);
  const timeless = (value: { index: { buildMs: number } }) => ({
    ...value,
    index: { ...value.index, buildMs: 0 },
  });
  expect(timeless(first.value)).toEqual(timeless(off.value));
  expect(timeless(second.value)).toEqual(timeless(off.value));
  // Nothing is written in the repository.
  expect(readdirSync(join(root, '.agent')).sort()).toEqual([
    'decisions',
    'knowledge',
    'memory-vectors',
    'memory.json',
  ]);
});

test('parallel status and search processes share the cache without a failure', async () => {
  const root = await setup();
  const home = fixture();
  const cache = join(fixture(), 'cache');
  const env = { IGLO_MEMORY_CACHE_DIR: cache };
  const round = () =>
    Promise.all(
      Array.from({ length: 6 }, (_, at) =>
        cli(root, home, at % 2 ? ['status'] : ['search', 'refresh token'], undefined, env),
      ),
    );
  for (const results of [await round(), await round()]) {
    for (const [at, { exit, value }] of results.entries()) {
      // No key: search fails after building the index, the same way every time.
      if (at % 2) expect(exit).toBe(0);
      else expect(value.error.code).toBe(results[0]!.value.error.code);
    }
    const described = results.filter((_, at) => at % 2).map(({ value }) => value);
    for (const value of described)
      expect({ ...value.index, buildMs: 0 }).toEqual({
        ...described[0].index,
        buildMs: 0,
      });
  }
  expect(entries(join(cache, 'index'))).toHaveLength(1);
  expect(readdirSync(join(cache, 'index/v1/entries')).filter((n) => n.startsWith('.tmp'))).toEqual(
    [],
  );
});

test('at most eight entries are kept, the most recently used first', async () => {
  const root = await setup();
  const cache = fixture();
  const note = join(root, '.agent/decisions/adr.md');
  for (let at = 0; at < 10; at++) {
    writeFileSync(note, `# Decision ${at}\nUse committed vectors.\n`);
    expect(cachedBuild(root, cache).saved).toBe(true);
  }
  expect(entries(cache)).toHaveLength(8);
  // The newest entry survives and is a hit.
  expect(cachedBuild(root, cache).hit).toBe(true);
});

test('store files changed too recently for their status to be trusted get no stamp', async () => {
  // Every store file counts as just written, whatever the machine's speed.
  stampClock.racyAfter = () => 0n;
  const root = await setup();
  const cache = fixture();
  // Just written by prepare: every hit checks the store files again.
  expect(cachedBuild(root, cache)).toMatchObject({ hit: false, saved: true });
  expect(cachedBuild(root, cache)).toMatchObject({ hit: true, verified: true });
  expect(cachedBuild(root, cache)).toMatchObject({ hit: true, verified: true });
  expect(existsSync(join(cache, 'v1/stamps'))).toBe(false);
  // Once they are old enough, the stamp is written and trusted.
  stampClock.racyAfter = () => 2n ** 63n;
  expect(cachedBuild(root, cache)).toMatchObject({ hit: true, verified: true });
  expect(cachedBuild(root, cache)).toMatchObject({ hit: true, verified: false });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a build that could not read a vector file is not saved',
  async () => {
    const root = await setup();
    const cache = fixture();
    const name = storeFiles(root).find((file) => file.endsWith('.f32'))!;
    const path = join(profileFolder(root), name);
    chmodSync(path, 0o000);
    try {
      expect(cachedBuild(root, cache)).toMatchObject({ hit: false, saved: false });
      expect(entries(cache)).toEqual([]);
    } finally {
      chmodSync(path, 0o644);
    }
    expect(cachedBuild(root, cache)).toMatchObject({ hit: false, saved: true });
  },
);

test('configured sources are part of the key and are what the cache walks', async () => {
  const root = await setup();
  const custom: Config = { ...config, sources: ['docs'] };
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs/guide.md'), '# Guide\nRotate the refresh token weekly.\n');
  await prepare(root, custom, embedding, () => 'dummy');
  const cache = fixture();
  expect(cachedBuild(root, cache)).toMatchObject({ hit: false, saved: true });
  const configured = cachedBuild(root, cache, custom);
  expect(configured).toMatchObject({ hit: false, saved: true });
  expect(configured.built.index.sources.map((source) => source.source)).toEqual(['docs/guide.md']);
  expect(cachedBuild(root, cache, custom).hit).toBe(true);
  // A note in the configured folder changes the key; one outside it does not.
  writeFileSync(join(root, '.agent/knowledge/auth.md'), '# Other\nNot a configured source.\n');
  expect(cachedBuild(root, cache, custom).hit).toBe(true);
  writeFileSync(join(root, 'docs/guide.md'), '# Guide\nRotate the refresh token daily.\n');
  expect(cachedBuild(root, cache, custom)).toMatchObject({ hit: false, saved: true });
});
