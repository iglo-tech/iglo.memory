import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { formattedInput, sha256 } from '@/src/chunks';
import { buildIndex } from '@/src/build-index';
import { AppError } from '@/src/errors';
import { get } from '@/src/get';
import { PaidCache } from '@/src/paid-cache';
import { prepare } from '@/src/prepare';
import { gc, search, status } from '@/src/search';
import { activeProfile, profileShort, vectorKey } from '@/src/vectors';
import { cleanup, cli, fixture } from '@/test/helpers';
import {
  embedder,
  f32,
  keysOf,
  notes,
  plant,
  profileFolder,
  provider,
  QWEN,
  quiet,
  relativeProfile,
  SMALL,
  storeFiles,
  treeState,
  vectorFor,
} from '@/test/v1-fixture';

afterEach(cleanup);
const key = () => 'key';
const missingKey = () => ({ source: 'missing' as const });
const NOTES = {
  '.agent/knowledge/auth.md':
    '# Auth\n\nRefresh tokens rotate after every refresh.\n\n- tokens expire hourly\n- keys live in the vault\n',
  '.agent/knowledge/deploy.md': '# Deploy\n\nStaging listens on port 8443.\n',
};
async function prepared(files: Record<string, string> = NOTES, config = QWEN, dimensions = 4096) {
  const root = notes(files, config);
  const stub = embedder(dimensions);
  await prepare(root, config, stub.embedding, key);
  return root;
}
const failure = (operation: () => unknown) => {
  try {
    operation();
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected a failure');
};

test('each vector is one file named by profile, key and content digest', async () => {
  const root = await prepared();
  const profile = activeProfile(QWEN.embedding.model);
  expect(profileShort(profile)).toBe(profile.profile.slice(7, 19));
  const units = keysOf(root);
  const files = storeFiles(root).filter((path) => path.endsWith('.f32'));
  expect(files).toHaveLength(new Set(units.map(({ key }) => key)).size);
  for (const { unit, key } of units) {
    expect(key).toBe(vectorKey(profile, unit.chunkHash));
    const path = files.find((file) => file.includes(`/${key}.`))!;
    expect(path).toMatch(
      new RegExp(`^${relativeProfile()}/${key.slice(0, 2)}/${key}\\.[a-f0-9]{8}\\.f32$`),
    );
    const bytes = readFileSync(join(root, path));
    expect(bytes.length).toBe(4096 * 4);
    expect(path.slice(-12, -4)).toBe(sha256(bytes).slice(0, 8));
    // Raw float32 little-endian values of the embedding, nothing else.
    expect(
      bytes.equals(f32(vectorFor(formattedInput(QWEN.project, unit, QWEN.embedding.model)))),
    ).toBe(true);
  }
  expect(storeFiles(root)).toContain(`${relativeProfile()}/roots/knowledge`);
  const built = buildIndex(root, QWEN);
  expect(built.stats).toMatchObject({ unembedded: 0, invalid: [], skipped: 0 });
  expect(built.stats.vectors).toBe(files.length);
  expect(built.stats.profile).toBe(profile.profile);
});

test('invalid files are ignored, listed, and leave their units unembedded', async () => {
  const root = await prepared();
  const units = keysOf(root);
  const keys = [...new Set(units.map(({ key }) => key))];
  expect(keys.length).toBeGreaterThanOrEqual(4);
  const folder = profileFolder(root);
  const fileOf = (key: string) =>
    readdirSync(join(folder, key.slice(0, 2))).find((name) => name.startsWith(key))!;
  const replace = (key: string, bytes: Buffer, vh8?: string) => {
    unlinkSync(join(folder, key.slice(0, 2), fileOf(key)));
    return plant(root, key, bytes, QWEN, vh8);
  };
  const good = vectorFor('x');
  const invalid = [
    // Bytes that do not match the name's digest.
    replace(keys[0]!, f32(good), '00000000'),
    // A length the default profile does not have.
    replace(keys[1]!, f32(good.slice(0, 100))),
    // Not a multiple of 4.
    replace(keys[2]!, Buffer.concat([f32(good), Buffer.from([1])])),
    // All zero.
    replace(keys[3]!, f32(good.map(() => 0))),
  ];
  if (keys[4]) {
    const nan = [...good];
    nan[7] = Number.NaN;
    invalid.push(replace(keys[4], f32(nan)));
  }
  const report = await status(root, QWEN, missingKey);
  expect(report.index.invalid.toSorted()).toEqual(invalid.toSorted());
  expect(report.index.unembedded).toBe(invalid.length);
  expect(report.index.vectors).toBe(keys.length - invalid.length);
  expect(report.stale).toBe(true);
  // Paths are repository-relative.
  for (const path of report.index.invalid) expect(path.startsWith('.agent/')).toBe(true);
});

test.skipIf(process.platform === 'darwin' || process.getuid?.() === 0)(
  'a vector file that cannot be read is skipped, never listed invalid or deleted',
  async () => {
    const root = await prepared();
    const { key: unreadable } = keysOf(root)[0]!;
    const bucket = join(profileFolder(root), unreadable.slice(0, 2));
    const name = readdirSync(bucket).find((file) => file.startsWith(unreadable))!;
    chmodSync(join(bucket, name), 0o000);
    try {
      const report = await status(root, QWEN, missingKey);
      expect(report.index.invalid).toEqual([]);
      expect(report.index.unembedded).toBe(1);
      await gc(root, QWEN);
      expect(existsSync(join(bucket, name))).toBe(true);
      // prepare embeds it again; the rename replaces the unreadable file.
      const stub = embedder();
      const result = await prepare(root, QWEN, stub.embedding, key);
      expect(result).toMatchObject({ embeddedVectors: 1, written: 1 });
      expect((await status(root, QWEN, missingKey)).index).toMatchObject({
        unembedded: 0,
        invalid: [],
      });
    } finally {
      chmodSync(join(bucket, name), 0o644);
    }
  },
);

test('of several files of one key, the first valid one by name wins', async () => {
  const root = await prepared();
  const { key } = keysOf(root)[0]!;
  const folder = join(profileFolder(root), key!.slice(0, 2));
  const original = readdirSync(folder).find((name) => name.startsWith(key!))!;
  const other = vectorFor('other');
  // A valid file sorted first wins; whichever machine reads it.
  const first = plant(root, key!, f32(other), QWEN, '0'.repeat(8));
  // Its name does not match its bytes: invalid, so the original wins.
  expect(buildIndex(root, QWEN).stats.invalid).toEqual([first]);
  expect(buildIndex(root, QWEN).vectors.get(key!)).toEqual(
    new Float32Array(readFileSync(join(folder, original)).buffer.slice(0)),
  );
  unlinkSync(join(root, first));
  const bytes = f32(other);
  const digest = sha256(bytes).slice(0, 8);
  const name = `${key}.${digest}.f32`;
  plant(root, key!, bytes);
  const winner = [name, original].sort()[0];
  const built = buildIndex(root, QWEN);
  expect(built.stats.invalid).toEqual([]);
  expect(Buffer.from(built.vectors.get(key!)!.buffer)).toEqual(readFileSync(join(folder, winner!)));
  // gc keeps only the winner.
  const result = await gc(root, QWEN);
  expect(result.removed).toBe(1);
  expect(readdirSync(folder).filter((file) => file.startsWith(key!))).toEqual([winner!]);
});

test('two valid files of different lengths fail a profile without a fixed length', async () => {
  const root = await prepared(NOTES, SMALL, 2);
  const [first, second] = [...new Set(keysOf(root, SMALL).map(({ key }) => key))];
  const folder = join(profileFolder(root, SMALL), first!.slice(0, 2));
  const original = `${relativeProfile(SMALL)}/${first!.slice(0, 2)}/${readdirSync(folder).find((n) => n.startsWith(first!))}`;
  expect(buildIndex(root, SMALL).dimensions).toBe(2);
  const other = plant(root, second!, f32([1, 2, 3]), SMALL);
  const error = failure(() => buildIndex(root, SMALL));
  expect(error.code).toBe('INDEX_INVALID');
  expect(error.details?.reason).toBe('dimension_mismatch');
  const paths = error.details!.files!.map((file) => file.path);
  expect(paths).toHaveLength(2);
  expect(paths).toContain(other);
  for (const path of paths) expect(path.startsWith(relativeProfile(SMALL) + '/')).toBe(true);
  // The message names no absolute path.
  expect(JSON.stringify(error.details)).not.toContain(root);
  // prepare and gc refuse too, deleting nothing.
  const before = storeFiles(root);
  await expect(prepare(root, SMALL, embedder(2).embedding, key)).rejects.toMatchObject({
    code: 'INDEX_INVALID',
  });
  await expect(gc(root, SMALL)).rejects.toMatchObject({ code: 'INDEX_INVALID' });
  expect(storeFiles(root)).toEqual(before);
  expect(original).toBeTruthy();
});

test.skipIf(process.platform === 'darwin')(
  'symlinks: a linked vector file is invalid, a linked folder fails the store',
  async () => {
    const root = await prepared();
    const { key } = keysOf(root)[0]!;
    const bucket = join(profileFolder(root), key!.slice(0, 2));
    const name = readdirSync(bucket).find((file) => file.startsWith(key!))!;
    const outside = join(fixture(), 'outside.f32');
    renameSync(join(bucket, name), outside);
    symlinkSync(outside, join(bucket, name));
    expect(buildIndex(root, QWEN).stats.invalid).toEqual([
      `${relativeProfile()}/${key!.slice(0, 2)}/${name}`,
    ]);
    // gc unlinks the link, never its target.
    await gc(root, QWEN);
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(join(bucket, name))).toBe(false);
    // A bucket that is a symlink.
    const copy = join(fixture(), 'bucket');
    cpSync(bucket, copy, { recursive: true });
    rmSync(bucket, { recursive: true });
    symlinkSync(copy, bucket);
    let error = failure(() => buildIndex(root, QWEN));
    expect(error.code).toBe('INDEX_INVALID');
    expect(error.details).toMatchObject({
      reason: 'not_directory',
      files: [{ path: `${relativeProfile()}/${key!.slice(0, 2)}`, reason: 'not_directory' }],
    });
    unlinkSync(bucket);
    // A profile folder that is a symlink.
    const profile = profileFolder(root);
    const moved = join(fixture(), 'profile');
    cpSync(profile, moved, { recursive: true });
    rmSync(profile, { recursive: true });
    symlinkSync(moved, profile);
    error = failure(() => buildIndex(root, QWEN));
    expect(error.details).toMatchObject({ reason: 'not_directory' });
    expect(error.details!.files![0]!.path).toBe(relativeProfile());
  },
);

test('search, get and status never write into the repository; search writes only the cache', async () => {
  const root = await prepared();
  // A note prepare has not seen: search embeds it into the cache.
  writeFileSync(join(root, '.agent/knowledge/new.md'), '# New\n\nCanary deploys go first.\n');
  const before = treeState(root);
  const directory = join(fixture(), 'cache');
  const upstream = provider();
  const result = await search(root, QWEN, 'canary deploys', undefined, key, {
    ...quiet,
    cache: new PaidCache(directory),
    fetch: upstream.fetch,
  });
  expect(result).toMatchObject({ found: true, stale: true });
  expect(result.index.autoEmbedded).toBeGreaterThan(0);
  expect(existsSync(join(directory, 'v1', 'embedding'))).toBe(true);
  const id = result.results[0]!.passageId;
  expect(get(root, QWEN, [id]).passages[0]!.passageId).toBe(id);
  await status(root, QWEN, missingKey);
  expect(treeState(root)).toEqual(before);
  // The CLI too, with no key: status and get still work and write nothing.
  const home = fixture();
  expect((await cli(root, home, ['status'])).exit).toBe(0);
  expect((await cli(root, home, ['get', id])).exit).toBe(0);
  expect((await cli(root, home, ['search', 'canary'])).value.error.code).toBe('API_KEY_MISSING');
  expect(treeState(root)).toEqual(before);
});

test('get returns passages from the notes as they are now', async () => {
  const root = await prepared();
  const [chunk] = buildIndex(root, QWEN).index.chunks;
  // No vector store is needed at all.
  rmSync(join(root, '.agent/memory-vectors'), { recursive: true });
  const result = get(root, QWEN, [chunk!.passageId]);
  expect(result).toMatchObject({ responseVersion: 3, passages: [{ text: chunk!.text }] });
  expect(result).not.toHaveProperty('preparedAt');
  // An edited passage has a new ID: the old one is gone.
  writeFileSync(join(root, chunk!.source), '# Changed\n\nEverything is different.\n');
  expect(failure(() => get(root, QWEN, [chunk!.passageId])).code).toBe('PASSAGE_NOT_FOUND');
});

test('root markers record which source roots hold notes', async () => {
  const root = await prepared({ '.agent/knowledge/a.md': '# A\n\nAlpha.\n' });
  const markers = () => readdirSync(join(profileFolder(root), 'roots')).sort();
  expect(markers()).toEqual(['knowledge']);
  writeFileSync(join(root, '.agent/decisions/d.md'), '# D\n\nDecided.\n');
  await prepare(root, QWEN, embedder().embedding, key);
  expect(markers()).toEqual(['decisions', 'knowledge']);
  // A root that is present but empty loses its marker.
  unlinkSync(join(root, '.agent/decisions/d.md'));
  await prepare(root, QWEN, embedder().embedding, key);
  expect(markers()).toEqual(['knowledge']);
  // decisions is empty and unmarked: removing it is fine.
  rmSync(join(root, '.agent/decisions'), { recursive: true });
  await prepare(root, QWEN, embedder().embedding, key);
  expect((await gc(root, QWEN)).removed).toBe(0);
  // knowledge is marked: missing, it fails prepare and gc, and nothing is deleted.
  const before = storeFiles(root);
  cpSync(join(root, '.agent/knowledge'), join(fixture(), 'saved'), { recursive: true });
  rmSync(join(root, '.agent/knowledge'), { recursive: true });
  await expect(prepare(root, QWEN, embedder().embedding, key)).rejects.toMatchObject({
    code: 'SOURCE_MISSING',
  });
  await expect(gc(root, QWEN)).rejects.toMatchObject({ code: 'SOURCE_MISSING' });
  const home = fixture();
  expect((await cli(root, home, ['gc'])).value.error.code).toBe('SOURCE_MISSING');
  expect(storeFiles(root)).toEqual(before);
  // Markers belong to a profile: another model has none, so its prepare runs.
  const other = notes({}, SMALL);
  rmSync(join(other, '.agent/knowledge'), { recursive: true });
  cpSync(join(root, '.agent/memory-vectors'), join(other, '.agent/memory-vectors'), {
    recursive: true,
  });
  await prepare(other, SMALL, embedder(2).embedding, key);
  expect(existsSync(join(profileFolder(other), 'roots/knowledge'))).toBe(true);
});

test('a repository with one root and no other folder prepares and searches', async () => {
  const root = notes({ '.agent/decisions/only.md': '# Only\n\nThe one decision.\n' }, QWEN, false);
  await prepare(root, QWEN, embedder().embedding, key);
  expect(readdirSync(join(profileFolder(root), 'roots'))).toEqual(['decisions']);
  const result = await search(root, QWEN, 'decision', embedder().embedding, key, quiet);
  expect(result).toMatchObject({ found: true, stale: false });
  expect((await gc(root, QWEN)).removed).toBe(0);
});

test('gc deletes unused files of the active profile only; --all-profiles the others', async () => {
  const root = await prepared();
  const folder = profileFolder(root);
  // Another model's vectors.
  await prepare(root, SMALL, embedder(2).embedding, key);
  const otherProfile = profileFolder(root, SMALL);
  expect(existsSync(otherProfile)).toBe(true);
  // An unused vector, an unused skip marker, a leftover temporary file and an unknown file.
  const unused = 'f'.repeat(64);
  plant(root, unused, f32(vectorFor('gone')));
  mkdirSync(join(folder, 'ff'), { recursive: true });
  writeFileSync(join(folder, 'ff', `${unused.slice(0, 63)}e.skip`), 'input_too_large\n');
  writeFileSync(join(folder, 'ff', `.iglo-${crypto.randomUUID()}.tmp`), 'x');
  writeFileSync(join(folder, 'ff', 'README'), 'mine');
  // A used vector's copy in a bucket that does not match its key, and leftover
  // temporary files beside the buckets and among the root markers.
  const { key: used } = keysOf(root).find(({ key }) => !key.startsWith('ff'))!;
  const usedName = readdirSync(join(folder, used.slice(0, 2))).find((name) =>
    name.startsWith(used),
  )!;
  copyFileSync(join(folder, used.slice(0, 2), usedName), join(folder, 'ff', usedName));
  writeFileSync(join(folder, `.iglo-${crypto.randomUUID()}.tmp`), 'x');
  writeFileSync(join(folder, 'roots', `.iglo-${crypto.randomUUID()}.tmp`), 'x');
  const kept = storeFiles(root).filter((path) => path.startsWith(relativeProfile() + '/'));
  const result = await gc(root, QWEN);
  expect(result).toMatchObject({ responseVersion: 3, removed: 6, removedProfiles: 0 });
  expect(readdirSync(join(folder, 'roots')).some((name) => name.endsWith('.tmp'))).toBe(false);
  expect(readdirSync(folder).some((name) => name.endsWith('.tmp'))).toBe(false);
  expect(existsSync(join(folder, used.slice(0, 2), usedName))).toBe(true);
  expect(readdirSync(join(folder, 'ff'))).toEqual(['README']);
  expect(existsSync(otherProfile)).toBe(true);
  expect(result.retainedVectors).toBe(
    kept.filter((path) => path.endsWith('.f32') && !path.includes('/ff/')).length,
  );
  const home = fixture();
  const all = await cli(root, home, ['gc', '--all-profiles']);
  expect(all.value).toMatchObject({ removed: 0, removedProfiles: 1 });
  expect(existsSync(otherProfile)).toBe(false);
  expect(existsSync(folder)).toBe(true);
  expect((await cli(root, home, ['gc', '--all'])).value.error.code).toBe('ARGUMENT_INVALID');
});

test('skip markers: written for unembeddable passages, honored, never retried', async () => {
  const files = {
    ...NOTES,
    '.agent/knowledge/bad.md': '# Bad\n\nPOISON passage.\n',
  };
  const root = notes(files);
  const rejecting = provider(4096, (inputs) =>
    inputs.some((input) => input.includes('POISON'))
      ? new Response('{"error":{"code":400,"message":"bad input"}}', { status: 400 })
      : undefined,
  );
  const cache = () => new PaidCache(join(fixture(), 'cache'));
  const result = await prepare(root, QWEN, undefined, key, undefined, {
    cache: cache(),
    fetch: rejecting.fetch,
  });
  expect(result.skippedDocuments).toEqual([
    { source: '.agent/knowledge/bad.md', reason: 'provider_rejected' },
  ]);
  const skips = storeFiles(root).filter((path) => path.endsWith('.skip'));
  expect(skips).toHaveLength(1);
  expect(readFileSync(join(root, skips[0]!), 'utf8')).toBe('provider_rejected\n');
  // A rerun sends nothing: the marker is honored.
  const quietProvider = provider();
  const again = await prepare(root, QWEN, undefined, key, undefined, {
    cache: cache(),
    fetch: quietProvider.fetch,
  });
  expect(quietProvider.sent).toEqual([]);
  expect(again.skippedDocuments).toEqual(result.skippedDocuments);
  expect(again.written).toBe(0);
  // status and search agree; the skipped unit is neither unembedded nor stale.
  const report = await status(root, QWEN, missingKey);
  expect(report).toMatchObject({
    stale: false,
    skippedDocuments: result.skippedDocuments,
    index: { skipped: 1, unembedded: 0 },
  });
  const searchProvider = provider();
  const found = await search(root, QWEN, 'refresh tokens', undefined, key, {
    ...quiet,
    cache: cache(),
    fetch: searchProvider.fetch,
  });
  expect(found).toMatchObject({ stale: false, index: { skipped: 1, unembedded: 0 } });
  // Abstention stays on: confidence is rated.
  expect(found).toMatchObject({ found: true, confidence: 'high' });
  // Only the question was embedded: the skipped passage is never retried.
  expect(searchProvider.sent).toHaveLength(1);
  expect(searchProvider.sent[0]!.join('')).not.toContain('POISON');
  // Once the note is gone, gc removes its marker.
  unlinkSync(join(root, '.agent/knowledge/bad.md'));
  expect((await gc(root, QWEN)).removed).toBe(1);
  expect(storeFiles(root).filter((path) => path.endsWith('.skip'))).toEqual([]);
});

test('a stored input_too_large marker is honored by prepare, status and search', async () => {
  // The chunker splits long notes until each passage fits, so the marker is planted.
  const root = notes(NOTES);
  const big = keysOf(root).find(({ unit }) => unit.source.endsWith('deploy.md'))!;
  const folder = join(profileFolder(root), big.key.slice(0, 2));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${big.key}.skip`), 'input_too_large\n');
  // A marker with other content is invalid, and ignored.
  const odd = keysOf(root).find(({ unit }) => unit.source.endsWith('auth.md'))!;
  mkdirSync(join(profileFolder(root), odd.key.slice(0, 2)), { recursive: true });
  writeFileSync(join(profileFolder(root), odd.key.slice(0, 2), `${odd.key}.skip`), 'nope\n');
  const upstream = provider();
  const result = await prepare(root, QWEN, undefined, key, undefined, { fetch: upstream.fetch });
  expect(result.skippedDocuments).toEqual([
    { source: '.agent/knowledge/deploy.md', reason: 'input_too_large' },
  ]);
  expect(upstream.sent.flat().some((input) => input.includes('8443'))).toBe(false);
  // gc (run by prepare) deleted the invalid marker; the honored one stays.
  expect(storeFiles(root).filter((path) => path.endsWith('.skip'))).toEqual([
    `${relativeProfile()}/${big.key.slice(0, 2)}/${big.key}.skip`,
  ]);
  expect(await status(root, QWEN, missingKey)).toMatchObject({
    skippedDocuments: [{ source: '.agent/knowledge/deploy.md', reason: 'input_too_large' }],
    stale: false,
    index: { skipped: 1, unembedded: 0 },
  });
});

test('a provider failure writes no skip marker', async () => {
  const root = notes({ '.agent/knowledge/only.md': '# Only\n\nPOISON passage.\n' });
  const upstream = provider(4096, () => new Response('{"error":{}}', { status: 400 }));
  const error = (await prepare(root, QWEN, undefined, key, undefined, {
    fetch: upstream.fetch,
  }).catch((e: unknown) => e)) as AppError;
  expect(error.code).toBe('EMBEDDING_FAILED');
  expect(storeFiles(root).filter((path) => path.endsWith('.skip'))).toEqual([]);
});

test('a BOM and CRLF line endings keep their coordinates', async () => {
  const original = '﻿# Heading\r\nPolish dokument.\r\n## Child\r\nBody';
  const normalized = original.replace(/\r\n?/g, '\n');
  const root = await prepared({ '.agent/knowledge/bom.md': original });
  const { index } = buildIndex(root, QWEN);
  const source = index.sources[0]!;
  expect(source.sourceHash).toBe('sha256:' + sha256(normalized));
  expect(source.lineStarts).toEqual([0, 11, 28, 37]);
  for (const chunk of index.chunks)
    expect(Array.from(normalized).slice(chunk.start, chunk.end).join('')).toBe(chunk.text);
});

test('an unknown model is embedded one input per request', async () => {
  const custom = { ...QWEN, embedding: { model: 'custom-model' } };
  const root = notes(
    { '.agent/knowledge/a.md': '# One\nFirst body.\n\n# Two\nSecond body.' },
    custom,
  );
  const stub = embedder(3);
  await prepare(root, custom, stub.embedding, key);
  expect(stub.calls.map((inputs) => inputs.length)).toEqual([1, 1]);
  expect(buildIndex(root, custom).stats).toMatchObject({ unembedded: 0, vectors: 2 });
});

test('an empty index is an empty answer; the deadline still comes first', async () => {
  const root = notes({});
  const noNetwork = () => {
    throw new Error('UNEXPECTED_NETWORK');
  };
  await expect(
    search(root, QWEN, 'q', noNetwork, noNetwork, { deadline: performance.now() - 1 }),
  ).rejects.toThrow('total deadline');
  const empty = await search(root, QWEN, 'q', noNetwork, key, quiet);
  expect(empty).toMatchObject({
    responseVersion: 3,
    found: false,
    reason: 'empty_index',
    results: [],
    stale: false,
    index: { vectors: 0, unembedded: 0 },
  });
});
