// Frontmatter metadata (roadmap M3): `prepare` reads a note's leading YAML
// frontmatter into a small, bounded `metadata` object, stored per document, and
// search and get return it with each passage. It is informational: nothing
// ranks, filters or hides on it (docs/decisions.md, "Frontmatter metadata").
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHUNKER, chunkSource } from '@/src/chunks';
import type { Config } from '@/src/config';
import { METADATA_LIMITS, parseFrontmatter } from '@/src/frontmatter';
import { get } from '@/src/get';
import { prepare } from '@/src/prepare';
import { search } from '@/src/search';
import { indexPath, parseSnapshot, readSnapshot, SCANNER } from '@/src/store';
import { cleanup, cli, fixture, repository } from '@/test/helpers';
import { version } from '@/package.json';

afterEach(cleanup);

const config: Config = {
  project: 'fixture',
  embedding: { model: 'openai/text-embedding-3-small' },
};
const parse = (text: string) => parseFrontmatter(text.split('\n'));

test('flat scalars and lists of scalars are read; types follow plain YAML', () => {
  expect(
    parse(
      [
        'title: Auth',
        'status: superseded',
        'date: 2026-12-04',
        'draft: false',
        'priority: 2',
        'ratio: 0.5',
        "quoted: 'it''s'",
        'escaped: "caf\\u00e9 \\"x\\""',
        'comment: value # a note',
        'url: https://example.com/a',
        'time: 12:30',
        'tags: [auth, "tokens, refresh", 3]',
        'aliases:',
        '  - one',
        "  - 'two'",
        'related:',
        '- a.md',
        '# a comment',
        '',
      ].join('\n'),
    ),
  ).toEqual({
    title: 'Auth',
    status: 'superseded',
    // Dates stay strings: no timestamp type is resolved.
    date: '2026-12-04',
    draft: false,
    priority: 2,
    ratio: 0.5,
    quoted: "it's",
    escaped: 'café "x"',
    comment: 'value',
    url: 'https://example.com/a',
    time: '12:30',
    tags: ['auth', 'tokens, refresh', 3],
    aliases: ['one', 'two'],
    related: ['a.md'],
  });
});

test('nested values, nulls, block scalars, anchors, aliases and tags drop only their key', () => {
  expect(
    parse(
      [
        'status: accepted',
        'nested:',
        '  a: 1',
        'nested list: [a, [b]]',
        'mapping: {a: 1}',
        'list of maps:',
        '  - a: 1',
        'empty:',
        'nothing: ~',
        'none: null',
        'empty list: []',
        'block: |',
        '  text',
        'folded: >',
        '  text',
        'multi line: first',
        '  second',
        'anchor: &a x',
        'alias: *a',
        'python: !!python/object:os.system x',
        'custom: !include secrets.yml',
        'newline: "a\\nb"',
        'tab: "a\tb"',
        'colon: a: b',
        '__proto__: polluted',
        'date: 2026-12-04',
      ].join('\n'),
    ),
  ).toEqual({ status: 'accepted', date: '2026-12-04' });
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

test('frontmatter that is not a flat mapping yields no metadata at all', () => {
  for (const text of [
    'title: "unterminated',
    "title: 'unterminated",
    'tags: [a, b',
    'title: "closed" trailing',
    'a: 1\na: 2',
    '  indented: first',
    '- a list',
    '',
    '# only a comment',
    'empty:',
  ])
    expect(parse(text)).toBeUndefined();
});

test('metadata stays bounded: long values, lists and keys drop their key; at most 16 keys', () => {
  const long = 'x'.repeat(METADATA_LIMITS.valueLength + 1);
  const ok = 'y'.repeat(METADATA_LIMITS.valueLength);
  expect(
    parse(
      [
        `long: ${long}`,
        `ok: ${ok}`,
        `${'k'.repeat(METADATA_LIMITS.keyLength + 1)}: value`,
        `many: [${Array.from({ length: METADATA_LIMITS.items + 1 }, (_, i) => i).join(', ')}]`,
        `wide: [${'z'.repeat(METADATA_LIMITS.itemLength + 1)}]`,
      ].join('\n'),
    ),
  ).toEqual({ ok });
  // Code points, not UTF-16 units.
  expect(parse(`emoji: ${'😀'.repeat(METADATA_LIMITS.valueLength)}`)).toBeDefined();
  const keys = parse(Array.from({ length: 40 }, (_, i) => `key${i}: ${i}`).join('\n'))!;
  expect(Object.keys(keys)).toEqual(
    Array.from({ length: METADATA_LIMITS.keys }, (_, i) => `key${i}`),
  );
  // The whole object stays within its JSON budget.
  const wide = parse(
    Array.from(
      { length: 16 },
      (_, i) => `list${i}: [${Array.from({ length: 16 }, () => 'w'.repeat(60)).join(', ')}]`,
    ).join('\n'),
  )!;
  expect(JSON.stringify(wide).length).toBeLessThanOrEqual(METADATA_LIMITS.json);
  expect(Object.keys(wide).length).toBeGreaterThan(0);
});

test('chunking records metadata only for a leading frontmatter block', () => {
  const note = '---\nstatus: accepted\n---\n# Auth\nTokens rotate.\n';
  const { document, chunks } = chunkSource('fixture', '.agent/decisions/auth.md', note);
  expect(document.metadata).toEqual({ status: 'accepted' });
  // The passages, and so their embedded input, are what they were before M3.
  expect(chunks.map((chunk) => chunk.text)).toEqual([note]);
  const bom = chunkSource('fixture', '.agent/decisions/auth.md', '﻿' + note).document;
  expect(bom.metadata).toEqual({ status: 'accepted' });
  for (const text of [
    '# Auth\n---\nstatus: accepted\n---\n',
    '---\n\nstatus: accepted\n---\n',
    '---\nstatus: "broken\n---\n# Auth\n',
  ])
    expect(chunkSource('fixture', '.agent/decisions/a.md', text).document.metadata).toBeUndefined();
});

const DECISION = '---\nstatus: superseded\ndate: 2026-11-30\ntags: [auth, tokens]\n---\n';
function setup(notes: Record<string, string>) {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  for (const [name, text] of Object.entries(notes)) writeFileSync(join(root, name), text);
  return root;
}
const embedding = async (inputs: string[]) =>
  inputs.map((input) => (input.includes('rotate') || input.endsWith('rotation') ? [1, 0] : [0, 1]));
const searchFor = (root: string) =>
  search(root, config, 'token rotation', embedding, () => 'fixture', {
    abstention: null,
    judging: null,
    reranking: async (_query, documents) =>
      documents
        .map((document, index) => ({ index, score: document.includes('rotate') ? 0.9 : 0.5 }))
        .sort((a, b) => b.score - a.score || a.index - b.index),
  });

test('search and get return the note metadata; a superseded note is still returned', async () => {
  const root = setup({
    '.agent/decisions/old.md': DECISION + '# Old auth\nTokens rotate weekly.\n',
    '.agent/knowledge/plain.md': '# Plain\nTokens rotate daily, no frontmatter here.\n',
    '.agent/knowledge/broken.md': '---\ntitle: "broken\n---\n# Broken\nTokens rotate hourly.\n',
  });
  await prepare(root, config, embedding, () => 'fixture');
  const results = (await searchFor(root)).results;
  expect(results.map((result) => result.source).sort()).toEqual([
    '.agent/decisions/old.md',
    '.agent/knowledge/broken.md',
    '.agent/knowledge/plain.md',
  ]);
  const bySource = new Map(results.map((result) => [result.source, result]));
  const metadata = { status: 'superseded', date: '2026-11-30', tags: ['auth', 'tokens'] };
  expect(bySource.get('.agent/decisions/old.md')!.metadata).toEqual(metadata);
  // No metadata: the field is omitted, not empty.
  expect('metadata' in bySource.get('.agent/knowledge/plain.md')!).toBe(false);
  expect('metadata' in bySource.get('.agent/knowledge/broken.md')!).toBe(false);
  const passages = (
    await get(
      root,
      config,
      results.map((result) => result.passageId),
    )
  ).passages;
  for (const passage of passages)
    if (passage.source === '.agent/decisions/old.md') expect(passage.metadata).toEqual(metadata);
    else expect('metadata' in passage).toBe(false);
});

test('the CLI prints metadata in get output and omits it when there is none', async () => {
  const root = setup({
    '.agent/decisions/old.md': DECISION + '# Old auth\nTokens rotate weekly.\n',
    '.agent/knowledge/plain.md': '# Plain\nTokens rotate daily.\n',
  });
  await prepare(root, config, embedding, () => 'fixture');
  const ids = readSnapshot(root, config).chunks.map((chunk) => chunk.passageId);
  const { value, exit } = await cli(root, fixture(), ['get', ...ids]);
  expect(exit).toBe(0);
  const bySource = new Map(
    (value.passages as Record<string, unknown>[]).map((passage) => [passage.source, passage]),
  );
  expect(bySource.get('.agent/decisions/old.md')!.metadata).toMatchObject({
    status: 'superseded',
  });
  expect(bySource.get('.agent/knowledge/plain.md')).not.toHaveProperty('metadata');
});

test('after an upgrade, prepare reads every file again once, adds metadata, and pays nothing', async () => {
  const root = setup({
    '.agent/decisions/old.md': DECISION + '# Old auth\nTokens rotate weekly.\n',
    '.agent/knowledge/plain.md': '# Plain\nTokens rotate daily.\n',
  });
  let embedded = 0;
  const counting = async (inputs: string[]) => {
    embedded += inputs.length;
    return embedding(inputs);
  };
  const messages: string[] = [];
  const run = () =>
    prepare(
      root,
      config,
      counting,
      () => 'fixture',
      (message) => messages.push(message),
    );
  await run();
  Bun.sleepSync(2100);
  await run();
  const current = readSnapshot(root, config);
  expect(current.scanner).toBe(SCANNER);
  expect(current.sources.every((document) => document.stat)).toBe(true);
  // What v0.1.14 published: no metadata, and its own scanner identity.
  const file = join(indexPath(root), 'snapshot.json');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  const older = {
    ...stored,
    scanner: `${CHUNKER}/0.1.14`,
    sources: stored.sources.map(
      ({ metadata: _metadata, ...document }: Record<string, unknown>) => document,
    ),
  };
  writeFileSync(file, JSON.stringify(older) + '\n');
  // It still works: search answers, without metadata.
  const before = (await searchFor(root)).results;
  expect(before.length).toBeGreaterThan(0);
  expect(before.every((result) => !('metadata' in result))).toBe(true);
  expect(SCANNER).not.toBe(`${CHUNKER}/${version}`);
  const paid = embedded;
  messages.length = 0;
  const upgraded = await run();
  expect(messages[0]).toStartWith('Scanned 2 documents (0 unchanged, not read again):');
  // Passage text is unchanged, so every vector is reused: no embedding request.
  expect(embedded).toBe(paid);
  expect(upgraded.cost.requests).toBe(0);
  expect(upgraded.embeddedVectors).toBe(0);
  const after = readSnapshot(root, config);
  expect(after.chunks).toEqual(current.chunks);
  expect(after.items).toEqual(current.items);
  expect(after.sources.find((source) => source.source.endsWith('old.md'))!.metadata).toEqual({
    status: 'superseded',
    date: '2026-11-30',
    tags: ['auth', 'tokens'],
  });
  // Ranking is unchanged; only the metadata field is new.
  const again = (await searchFor(root)).results;
  expect(again.map(({ metadata: _metadata, ...result }) => result)).toEqual(before);
  // Then the files are settled again and not read.
  messages.length = 0;
  await run();
  expect(messages[0]).toStartWith('Scanned 2 documents (2 unchanged, not read again):');
});

test('malformed stored metadata makes the snapshot invalid', async () => {
  const root = setup({ '.agent/decisions/old.md': DECISION + '# Old auth\nTokens rotate.\n' });
  await prepare(root, config, embedding, () => 'fixture');
  const stored = JSON.parse(readFileSync(join(indexPath(root), 'snapshot.json'), 'utf8'));
  expect(parseSnapshot(stored, config).sources[0]!.metadata).toEqual({
    status: 'superseded',
    date: '2026-11-30',
    tags: ['auth', 'tokens'],
  });
  for (const metadata of [
    null,
    {},
    [],
    'status',
    { nested: { a: 1 } },
    { list: [[1]] },
    { long: 'x'.repeat(METADATA_LIMITS.valueLength + 1) },
    { 'bad\nkey': 1 },
    JSON.parse('{"__proto__": 1}'),
    Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, i])),
  ]) {
    const sources = [{ ...stored.sources[0], metadata }];
    expect(() => parseSnapshot({ ...stored, sources }, config)).toThrow();
  }
});
