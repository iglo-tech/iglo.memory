// check.sh: serial
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CHUNKER, sha256 } from '@/src/chunks';
import { prepare } from '@/src/prepare';
import { search, status, gc } from '@/src/search';
import { readSnapshot, parseSnapshot, indexPath } from '@/src/store';
import { repository, cleanup } from '@/test/helpers';
import type { Config } from '@/src/config';
const config: Config = {
  project: 'coverage',
  embedding: { model: 'openai/text-embedding-3-small' },
};
afterEach(cleanup);
function setup() {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  return root;
}
const embed = async (inputs: string[]) => inputs.map(() => [1, 0]);
const key = () => 'fixture';
const noNetwork = () => {
  throw new Error('UNEXPECTED_NETWORK');
};

test('source coverage includes empty and whitespace sources; corrupted coordinates cannot load', async () => {
  const root = setup();
  const original = '\r\n# Zażółć\r\ne\u0301 👩‍💻\r\n\r\n## Suffix\r\n';
  writeFileSync(join(root, '.agent/knowledge/a.md'), original);
  writeFileSync(join(root, '.agent/knowledge/empty.md'), '');
  writeFileSync(join(root, '.agent/knowledge/space.md'), ' \n\t\n');
  await prepare(root, config, embed, key);
  const snapshot = readSnapshot(root, config);
  expect(snapshot.schemaVersion).toBe(4);
  expect(snapshot.documents).toBe(3);
  const source = snapshot.sources[0]!;
  const byId = new Map(snapshot.chunks.map((chunk) => [chunk.passageId, chunk]));
  expect(
    source.spans
      .map((span) => ('passageId' in span ? byId.get(span.passageId)!.text : span.text))
      .join(''),
  ).toBe(original.replace(/\r\n?/g, '\n'));
  expect(snapshot.chunks.some((chunk) => chunk.heading === 'Suffix')).toBe(true);
  for (const mutate of [
    (s: typeof snapshot) => {
      s.sources[0]!.lineStarts[1] = 999;
    },
    (s: typeof snapshot) => {
      s.sources[0]!.spans[0]!.end++;
    },
    (s: typeof snapshot) => {
      s.sources[0]!.sourceHash = 'sha256:' + '0'.repeat(64);
    },
    (s: typeof snapshot) => {
      s.chunks[0]!.start++;
    },
    (s: typeof snapshot) => {
      s.chunks[0]!.passageId = 'sha256:' + '0'.repeat(64);
    },
  ]) {
    const changed = structuredClone(snapshot);
    mutate(changed);
    expect(() => parseSnapshot(changed, config)).toThrow('index is invalid');
  }
});

test('moving an unchanged contextual passage reuses its vector but updates source identity', async () => {
  const root = setup();
  const file = join(root, '.agent/knowledge/a.md');
  writeFileSync(file, '# Heading\nUnchanged body.\n');
  await prepare(root, config, embed, key);
  const before = readSnapshot(root, config).chunks[0]!;
  writeFileSync(file, '\n\n# Heading\nUnchanged body.\n');
  const result = await prepare(root, config, noNetwork, noNetwork);
  const after = readSnapshot(root, config).chunks[0]!;
  expect(result.embeddedVectors).toBe(0);
  expect(after.vector).toBe(before.vector);
  expect(after.passageId).not.toBe(before.passageId);
  expect(after.startLine).toBe(before.startLine + 2);
});

test('schema-1 commands do not mutate; failed migration preserves bytes and explicit prepare migrates', async () => {
  const root = setup();
  const file = join(root, '.agent/knowledge/a.md');
  writeFileSync(file, '# Before\nOriginal source.');
  await prepare(root, config, embed, key);
  const snapshot = readSnapshot(root, config);
  const legacy = JSON.stringify({ ...snapshot, schemaVersion: 1 });
  const path = join(indexPath(root), 'snapshot.json');
  writeFileSync(path, legacy);
  const vectors = readdirSync(join(indexPath(root), 'vectors'));
  for (const operation of [
    () => search(root, config, 'before', noNetwork, noNetwork),
    () => status(root, config),
    () => gc(root, config),
  ]) {
    await expect(operation()).rejects.toThrow('incompatible');
    expect(readFileSync(path, 'utf8')).toBe(legacy);
    expect(readdirSync(join(indexPath(root), 'vectors'))).toEqual(vectors);
  }
  writeFileSync(file, '# After\nChanged source.');
  await expect(prepare(root, config, noNetwork, key)).rejects.toThrow('UNEXPECTED_NETWORK');
  expect(readFileSync(path, 'utf8')).toBe(legacy);
  await prepare(root, config, embed, key);
  expect(readSnapshot(root, config).schemaVersion).toBe(4);
});

test('a snapshot from the previous chunker is incompatible and prepare re-embeds every passage', async () => {
  const root = setup();
  const file = join(root, '.agent/knowledge/a.md');
  writeFileSync(file, '---\ntitle: Auth\nstatus: accepted\n---\n# Auth\n\nTokens expire.\n');
  await prepare(root, config, embed, key);
  expect(CHUNKER).toBe('markdown-lossless-v3');
  // The profile digest in the order used by profileFor.
  const profileDigest = (profile: Record<string, unknown>) =>
    'sha256:' +
    sha256(
      JSON.stringify([
        profile.baseUrl,
        profile.model,
        profile.dimensions,
        profile.encodingFormat,
        profile.inputFormatting,
        profile.chunker,
        profile.normalization,
        profile.tokenizer,
        profile.queryFormatting,
      ]),
    );
  // Relabel as a real v2 snapshot or receipt: previous chunker, matching digest.
  const relabel = (path: string) => {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    expect(profileDigest(value.profile)).toBe(value.profile.profile);
    value.profile.chunker = 'markdown-lossless-v2';
    value.profile.profile = profileDigest(value.profile);
    writeFileSync(path, JSON.stringify(value));
  };
  const path = join(indexPath(root), 'snapshot.json');
  relabel(path);
  const vectors = join(indexPath(root), 'vectors');
  for (const name of readdirSync(vectors)) if (name.endsWith('.json')) relabel(join(vectors, name));
  const stale = readFileSync(path, 'utf8');
  for (const operation of [
    () => search(root, config, 'auth', noNetwork, noNetwork),
    () => status(root, config),
  ]) {
    await expect(operation()).rejects.toThrow('incompatible');
    expect(readFileSync(path, 'utf8')).toBe(stale);
  }
  const result = await prepare(root, config, embed, key);
  const snapshot = readSnapshot(root, config);
  expect(result).toMatchObject({ reusedVectors: 0, embeddedVectors: snapshot.chunks.length });
  expect(snapshot.profile.chunker).toBe(CHUNKER);
  expect(snapshot.chunks.map((chunk) => chunk.headings)).toEqual([['Auth']]);
});

test('unknown custom models use single-input conservative batches without hidden configuration changes', async () => {
  const root = setup();
  writeFileSync(join(root, '.agent/knowledge/a.md'), '# One\nFirst body.\n\n# Two\nSecond body.');
  const custom = { ...config, embedding: { model: 'custom-model' } };
  const sizes: number[] = [];
  await prepare(
    root,
    custom,
    async (inputs) => {
      sizes.push(inputs.length);
      return embed(inputs);
    },
    key,
  );
  expect(sizes).toEqual([1, 1]);
  expect(readSnapshot(root, custom).profile.model).toBe('custom-model');
});

test('filesystem preparation preserves a UTF-8 BOM in source coverage and coordinates', async () => {
  const root = setup();
  const original = '\uFEFF# Heading\r\nPolish dokument.\r\n## Child\r\nBody';
  const normalized = original.replace(/\r\n?/g, '\n');
  await Bun.write(join(root, '.agent/knowledge/bom.md'), original);
  await prepare(root, config, embed, key);
  const snapshot = readSnapshot(root, config);
  const source = snapshot.sources[0]!;
  const byId = new Map(snapshot.chunks.map((chunk) => [chunk.passageId, chunk]));
  const restored = source.spans
    .map((span) => ('passageId' in span ? byId.get(span.passageId)!.text : span.text))
    .join('');
  expect(restored).toBe(normalized);
  expect(source.length).toBe(Array.from(normalized).length);
  expect(source.sourceHash).toBe('sha256:' + sha256(normalized));
  expect(source.lineStarts).toEqual([0, 11, 28, 37]);
  expect(snapshot.chunks.map((chunk) => chunk.headings)).toEqual([
    ['Heading'],
    ['Heading', 'Child'],
  ]);
  for (const chunk of snapshot.chunks) {
    expect(Array.from(normalized).slice(chunk.start, chunk.end).join('')).toBe(chunk.text);
  }
});

test('search deadline stops before loading and takes precedence after local stage failure', async () => {
  const root = setup();
  await prepare(root, config, embed, key);
  await expect(
    search(root, config, 'q', noNetwork, noNetwork, { deadline: performance.now() - 1 }),
  ).rejects.toThrow('total deadline');
  const empty = await search(root, config, 'q', noNetwork, noNetwork);
  expect(empty.results).toEqual([]);
  expect(empty).toMatchObject({ found: false, reason: 'empty_index' });
  await Bun.write(join(root, '.agent/knowledge/a.md'), '# Title\nbody');
  await prepare(root, config, embed, key);
  const deadline = performance.now() + 25;
  await expect(
    search(
      root,
      config,
      'q',
      embed,
      () => {
        while (performance.now() < deadline) {
          /* simulate synchronous credential work */
        }
        throw new Error('secret');
      },
      { deadline },
    ),
  ).rejects.toThrow('total deadline');
});
