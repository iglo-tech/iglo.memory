import { afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codePointLength, formattedInput, type Chunk } from '@/src/chunks';
import type { Config } from '@/src/config';
import { indexPath } from '@/src/legacy-index';
import { buildLexical, decodeLexical, encodeLexical, scoreLexical } from '@/src/lexical';
import { prepare } from '@/src/prepare';
import { PaidCache } from '@/src/paid-cache';
import { search } from '@/src/search';
import { cleanup, fixture, legacyIndex } from '@/test/helpers';
import {
  f32,
  keysOf,
  notes,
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
const NOTES = {
  '.agent/knowledge/auth.md':
    '# Auth\n\nRefresh tokens rotate after every refresh.\n\n- tokens expire hourly\n- keys live in the vault\n',
  '.agent/decisions/storage.md': '# Storage\n\nWe keep vectors in Git.\n',
};
const noEmbedding = async (): Promise<number[][]> => {
  throw new Error('UNEXPECTED_EMBEDDING');
};

function unit(passageId: string, text: string, headings: string[] = []): Chunk {
  return {
    passageId,
    text,
    source: '.agent/knowledge/a.md',
    headings,
    heading: headings.at(-1) ?? '',
    start: 0,
    end: text.length,
    startLine: 1,
    endLine: 1,
    chunkHash: passageId,
  };
}

async function migrates(config: Config, dimensions: number) {
  const root = notes(NOTES, config);
  const vector = (input: string) => vectorFor(input, dimensions);
  legacyIndex(root, config, vector);
  const upstream = provider(dimensions);
  const result = await prepare(root, config, noEmbedding, key, undefined, {
    cache: new PaidCache(join(fixture(), 'cache')),
    fetch: upstream.fetch,
  });
  const keys = new Map(keysOf(root, config).map(({ unit, key }) => [key, unit]));
  expect(upstream.sent).toEqual([]);
  expect(result).toMatchObject({
    responseVersion: 3,
    migratedFromV4: keys.size,
    written: keys.size,
    embeddedVectors: 0,
    cachedVectors: 0,
    cost: { requests: 0 },
  });
  expect(result).not.toHaveProperty('preparedAt');
  // Each vector under its key in the committed store, byte for byte.
  const files = storeFiles(root).filter((path) => path.endsWith('.f32'));
  expect(files).toHaveLength(keys.size);
  for (const [vectorKey, unit] of keys) {
    const path = files.find((file) => file.includes(`/${vectorKey}.`))!;
    expect(path.startsWith(relativeProfile(config) + '/')).toBe(true);
    expect(
      readFileSync(join(root, path)).equals(
        f32(vector(formattedInput(config.project, unit, config.embedding.model))),
      ),
    ).toBe(true);
  }
  // The old folder is gone once its vectors are verified in the new store.
  expect(existsSync(indexPath(root))).toBe(false);
  const found = await search(
    root,
    config,
    'refresh tokens',
    async (inputs) => inputs.map((input) => vector(input)),
    key,
    quiet,
  );
  expect(found).toMatchObject({ found: true, stale: false, index: { unembedded: 0 } });
}

test('prepare moves a v0.1.19 index into the committed store without a provider call', () =>
  migrates(QWEN, 4096));

test('the move needs no call for a model without a fixed dimension count either', () =>
  migrates(SMALL, 1536));

test('an invalid or incompatible old index falls back to a normal prepare', async () => {
  for (const damage of [
    (root: string) => writeFileSync(join(indexPath(root), 'snapshot.json'), '{not json'),
    (root: string) => {
      const path = join(indexPath(root), 'snapshot.json');
      const value = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...value, project: 'someone-else' }));
    },
    (root: string) => {
      const path = join(indexPath(root), 'snapshot.json');
      const value = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...value, schemaVersion: 3 }));
    },
  ]) {
    const root = notes(NOTES);
    legacyIndex(root, QWEN, (input) => vectorFor(input));
    damage(root);
    const upstream = provider();
    const result = await prepare(root, QWEN, undefined, key, undefined, {
      fetch: upstream.fetch,
    });
    const keys = new Set(keysOf(root).map(({ key }) => key));
    expect(result).toMatchObject({ migratedFromV4: 0, embeddedVectors: keys.size });
    expect(upstream.sent.flat()).toHaveLength(keys.size);
    expect(existsSync(indexPath(root))).toBe(false);
  }
});

test('a source root missing during the move is SOURCE_MISSING; the old index is kept', async () => {
  const root = notes(NOTES);
  legacyIndex(root, QWEN, (input) => vectorFor(input));
  rmSync(join(root, '.agent/knowledge'), { recursive: true });
  const before = treeState(root);
  const upstream = provider();
  const error = await prepare(root, QWEN, noEmbedding, key, undefined, {
    fetch: upstream.fetch,
  }).catch((caught: unknown) => caught);
  expect(error).toMatchObject({ code: 'SOURCE_MISSING' });
  expect(upstream.sent).toEqual([]);
  expect(treeState(root)).toEqual(before);
  expect(existsSync(join(indexPath(root), 'snapshot.json'))).toBe(true);
});

test('search on a repository with only the old index reads it never and deletes nothing', async () => {
  const root = notes(NOTES);
  legacyIndex(root, QWEN, (input) => vectorFor(input));
  const before = treeState(root);
  const result = await search(root, QWEN, 'refresh tokens', undefined, key, {
    ...quiet,
    cache: new PaidCache(join(fixture(), 'cache')),
    fetch: provider().fetch,
  });
  expect(result).toMatchObject({ found: true, stale: true, index: { vectors: 0 } });
  expect(result.index.autoEmbedded).toBeGreaterThan(0);
  expect(treeState(root)).toEqual(before);
  expect(existsSync(join(indexPath(root), 'snapshot.json'))).toBe(true);
});

test('code points are counted as Array.from counts them', () => {
  for (const text of [
    '',
    'ascii',
    'zażółć gęślą jaźń',
    'é 👩‍💻 🇵🇱',
    '\ud800',
    'a\udc00b',
    '\ud800𐀀',
    '\udc00\ud800',
    'x\ud83d',
  ])
    expect(codePointLength(text)).toBe(Array.from(text).length);
});

test('stored lexical postings decode to the index buildLexical made', () => {
  const units = [
    unit('a', 'rare common common 2024', ['Wdrożenie']),
    unit('b', 'common 7 constructor'),
    unit('c', 'other other', ['Inne']),
  ];
  const built = buildLexical(units);
  const stored = JSON.parse(JSON.stringify(encodeLexical(built, units)));
  // Positions, not 71-character passage IDs.
  expect(stored.fields.body.terms.common).toEqual([0, 2, 1, 1]);
  expect(stored.fields.body.lengths).toEqual([4, 3, 2]);
  const decoded = decodeLexical(stored, units);
  expect(decoded).toEqual(built);
  // Enumeration order matters for the stem and trigram scans.
  for (const name of ['body', 'headings', 'path'] as const) {
    expect(Object.keys(decoded.fields[name].terms)).toEqual(Object.keys(built.fields[name].terms));
    expect(Object.keys(decoded.fields[name].lengths)).toEqual(
      Object.keys(built.fields[name].lengths),
    );
  }
  for (const query of ['rare', 'common other', 'wdrozenie', '2024', 'constructor', 'comon'])
    expect(scoreLexical(decoded, query)).toEqual(scoreLexical(built, query));
  const field = stored.fields.body;
  for (const broken of [
    { ...field, terms: { ...field.terms, common: [1, 1, 0, 2] } },
    { ...field, terms: { ...field.terms, common: [0, 2, 0, 1] } },
    { ...field, terms: { ...field.terms, common: [0, 2, 3, 1] } },
    { ...field, terms: { ...field.terms, common: [0, 0, 1, 1] } },
    { ...field, terms: { ...field.terms, common: [0, 2, 1] } },
    { ...field, terms: { ...field.terms, common: [] } },
    { ...field, terms: { ...field.terms, Common: [0, 2, 1, 1] } },
    { ...field, lengths: [4, 3] },
    { ...field, lengths: [4, 3, 3] },
    { ...field, totalLength: 8 },
  ])
    expect(() =>
      decodeLexical({ ...stored, fields: { ...stored.fields, body: broken } }, units),
    ).toThrow(expect.objectContaining({ code: 'INDEX_INVALID' }));
  expect(() => decodeLexical(stored, units.slice(1))).toThrow(
    expect.objectContaining({ code: 'INDEX_INVALID' }),
  );
});
