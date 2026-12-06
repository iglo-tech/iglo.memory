// check.sh: serial
// Frontmatter metadata (roadmap M3): `prepare` reads a note's leading YAML
// frontmatter into a small, bounded `metadata` object, stored per document, and
// search and get return it with each passage. It is informational: nothing
// ranks, filters or hides on it (docs/decisions.md, "Frontmatter metadata").
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chunkSource } from '@/src/chunks';
import type { Config } from '@/src/config';
import { METADATA_LIMITS, parseFrontmatter, validMetadata } from '@/src/frontmatter';
import { get } from '@/src/get';
import { prepare } from '@/src/prepare';
import { search } from '@/src/search';
import { buildIndex } from '@/src/build-index';
import { cleanup, cli, fixture, repository } from '@/test/helpers';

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

test('numbers keep their type only when they read back as written', () => {
  expect(
    parse(
      [
        'version: 1.10',
        'zero: -0',
        'round: 1.0',
        'tiny: 0.0000001',
        'huge: 9007199254740993',
        'leading: 007',
        'ok: -12',
        'half: 0.25',
        'list: [1.10, 2, 2.50]',
      ].join('\n'),
    ),
  ).toEqual({
    version: '1.10',
    zero: '-0',
    round: '1.0',
    tiny: '0.0000001',
    huge: '9007199254740993',
    leading: '007',
    ok: -12,
    half: 0.25,
    list: ['1.10', 2, '2.50'],
  });
});

test('integer-like keys come first in the object; the first 16 in the file are kept', () => {
  const metadata = parse(['status: accepted', '2024: yes', '7: seven'].join('\n'))!;
  expect(Object.keys(metadata)).toEqual(['7', '2024', 'status']);
});

test('a U+2028 or U+2029 in a value drops only that key', () => {
  for (const separator of ['\u2028', '\u2029'])
    for (const line of [
      `title: a${separator}b`,
      `title: "a${separator}b"`,
      `title: 'a${separator}b'`,
      `title: [a, b${separator}c]`,
      `title: a${separator} # note`,
      `title: ${separator}a`,
    ])
      expect(parse(`status: accepted\n${line}\ndate: 2026-12-04`)).toEqual({
        status: 'accepted',
        date: '2026-12-04',
      });
  expect(parse('status: accepted\ntags:\n  - a\u2028b\ndate: 2026-12-04')).toEqual({
    status: 'accepted',
    date: '2026-12-04',
  });
  // A comment holding one does not drop the value before it.
  expect(parse('status: accepted # a\u2028b')).toEqual({ status: 'accepted' });
});

test('a pathological 100,000-character line parses in linear time', () => {
  const n = 100_000;
  const spaces = ' '.repeat(n);
  for (const line of [
    // The key line: a long key padding, then many `x ` and a separator.
    `a${spaces}: ${'x '.repeat(n / 2)}\u2028`,
    // No colon at all after the padding.
    `a${spaces}x`,
    `a${'\t '.repeat(n / 2)}:x`,
    // Comments and quotes.
    `a: ${'x #'.repeat(n / 3)}\u2028`,
    `a: "${'\\\\'.repeat(n / 2)}"`,
    `a: "${'\\u12'.repeat(n / 4)}"`,
    `a: [${'x, '.repeat(n / 3)}`,
    `a: ${'x: '.repeat(n / 3)}`,
  ]) {
    const started = performance.now();
    parse(line);
    expect(performance.now() - started).toBeLessThan(50);
  }
  // A list item.
  const started = performance.now();
  parse(`a:\n  - ${spaces}${'x '.repeat(n / 2)}\u2028`);
  expect(performance.now() - started).toBeLessThan(50);
});

/** A deterministic pseudo-random generator (mulberry32), so failures reproduce. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('whatever the frontmatter, the metadata survives a JSON round trip as valid', () => {
  const next = random(0x5eed);
  const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
  const atoms = [
    'a',
    'Z',
    'é',
    '😀',
    '\ud800',
    '0',
    '1',
    '9',
    '.',
    '-',
    '+',
    'e',
    'x',
    '_',
    '/',
    ' ',
    '\t',
    ':',
    '#',
    '"',
    "'",
    '\\',
    'u',
    '[',
    ']',
    '{',
    '}',
    ',',
    '&',
    '*',
    '!',
    '|',
    '>',
    '~',
    '?',
    '%',
    '@',
    '`',
    '\u0000',
    '\u0085',
    '\u2028',
    '\u2029',
    '\ufeff',
    'true',
    'False',
    'null',
    '__proto__',
    'constructor',
    '1.10',
    '-0',
    '2024',
    '\\u00e9',
    '\\n',
    '\\"',
    "''",
    'x'.repeat(70),
    'y'.repeat(210),
  ];
  const text = (length: number) => Array.from({ length }, () => pick(atoms)).join('');
  const keys = ['status', 'tags', '2024', 'k', 'a b', 'é', '__proto__', 'x'.repeat(65)];
  const line = () =>
    pick([
      () => `${pick(keys)}${sample % 2 ? '' : text(1)}: ${text(Math.floor(next() * 4))}`,
      () => `${pick(keys)}: ${pick(['', '"', "'"])}${text(Math.floor(next() * 3))}`,
      () => `${pick(keys)}: ${pick(['1.10', '-0', '12', '0.5', 'true', 'x'.repeat(70)])}`,
      () => `${pick(['', '  ', '\t'])}- ${text(Math.floor(next() * 3))}`,
      () => `${pick(keys)}: [${text(Math.floor(next() * 3))}, ${text(1)}]`,
      () => text(Math.floor(next() * 4)),
      () => pick(['', '# comment', 'key:', '  nested: 1']),
    ])();
  let kept = 0;
  let sample = 0;
  for (; sample < 5000; sample++) {
    const lines = Array.from({ length: Math.floor(next() * 6) }, line);
    const metadata = parseFrontmatter(lines);
    if (metadata === undefined) continue;
    kept++;
    expect(validMetadata(metadata)).toBe(true);
    const copy = JSON.parse(JSON.stringify(metadata));
    expect(validMetadata(copy)).toBe(true);
    expect(copy).toEqual(metadata);
  }
  // The generator does reach metadata, not only invalid frontmatter.
  expect(kept).toBeGreaterThan(500);
  // Edge cases written out.
  for (const lines of [
    ['n: 1.5', 'm: -7', 'b: true'],
    [`s: ${'😀'.repeat(METADATA_LIMITS.valueLength)}`],
    [`l: [${Array.from({ length: 16 }, () => 'w'.repeat(60)).join(', ')}]`],
    Array.from({ length: 40 }, (_, i) => `${i}: ${'v'.repeat(150)}`),
    ['"quoted key": 1', "e: '\\u00e9'", 'q: "\\u00e9"'],
  ]) {
    const metadata = parseFrontmatter(lines);
    if (metadata === undefined) continue;
    expect(validMetadata(JSON.parse(JSON.stringify(metadata)))).toBe(true);
  }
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
  const passages = get(
    root,
    config,
    results.map((result) => result.passageId),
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
  const ids = buildIndex(root, config).index.chunks.map((chunk) => chunk.passageId);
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

test('metadata is read from the notes at each search: an edit shows without prepare', async () => {
  const root = setup({
    '.agent/decisions/old.md': DECISION + '# Old auth\nTokens rotate weekly.\n',
    '.agent/knowledge/plain.md': '# Plain\nTokens rotate daily.\n',
  });
  await prepare(root, config, embedding, () => 'fixture');
  const before = await searchFor(root);
  expect(before.stale).toBe(false);
  writeFileSync(
    join(root, '.agent/decisions/old.md'),
    DECISION.replace('superseded', 'accepted') + '# Old auth\nTokens rotate weekly.\n',
  );
  let embedded = 0;
  const after = await search(
    root,
    config,
    'token rotation',
    async (inputs: string[]) => {
      embedded += inputs.length;
      return embedding(inputs);
    },
    () => 'fixture',
    {
      abstention: null,
      judging: null,
      reranking: async (_query, documents) =>
        documents
          .map((document, index) => ({ index, score: document.includes('rotate') ? 0.9 : 0.5 }))
          .sort((a, b) => b.score - a.score || a.index - b.index),
    },
  );
  // The edited note's passage is new to the store: search embeds it on the fly,
  // with the question, and reports the store stale until prepare.
  expect(embedded).toBe(2);
  expect(after).toMatchObject({ stale: true, index: { autoEmbedded: 1, unembedded: 0 } });
  const old = after.results.find((result) => result.source === '.agent/decisions/old.md')!;
  expect(old.metadata).toEqual({
    status: 'accepted',
    date: '2026-11-30',
    tags: ['auth', 'tokens'],
  });
  // Ranking is unchanged.
  const order = (results: { source: string; heading: string }[]) =>
    results.map(({ source, heading }) => [source, heading]);
  expect(order(after.results)).toEqual(order(before.results));
});
