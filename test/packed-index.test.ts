import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codePointLength, formattedInput, type Chunk } from '@/src/chunks';
import type { Config } from '@/src/config';
import { buildLexical, decodeLexical, encodeLexical, scoreLexical } from '@/src/lexical';
import { prepare } from '@/src/prepare';
import { indexPath, readSnapshot } from '@/src/store';
import { budgetFor } from '@/src/token-budget';
import { cleanup, repository } from '@/test/helpers';
afterEach(cleanup);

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
    ).toThrow('index is invalid');
  expect(() => decodeLexical(stored, units.slice(1))).toThrow('index is invalid');
});

test('a long context prefix is still derived and checked when a snapshot loads', async () => {
  const root = repository();
  const config: Config = { project: 'fixture', embedding: { model: 'qwen/qwen3-embedding-8b' } };
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  // Headings far over 256 tokens: the prefix is the digest form.
  const long = Array.from({ length: 120 }, (_, i) => `nagłówek${i}`).join(' ');
  writeFileSync(join(root, '.agent/knowledge/a.md'), `# ${long}\n- jeden punkt\n- drugi punkt\n`);
  writeFileSync(join(root, '.agent/knowledge/b.md'), '# Krótko\nZwykły tekst.\n');
  await prepare(
    root,
    config,
    async (inputs) => inputs.map(() => Array.from({ length: 4096 }, (_, i) => (i % 7) - 3)),
    () => 'key',
  );
  const snapshot = readSnapshot(root, config);
  const longChunk = snapshot.chunks.find((chunk) => chunk.heading === long)!;
  const input = formattedInput(config.project, longChunk, config.embedding.model);
  expect(input.startsWith('Context: ["context-sha256:')).toBe(true);
  expect(
    budgetFor(config.embedding.model).context(config.project, longChunk.source, longChunk.headings),
  ).not.toContain(long);
  // A heading edited in the stored snapshot no longer matches its hash.
  const path = join(indexPath(root), 'snapshot.json');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  for (const heading of [long + ' x', 'Krótko x']) {
    const target = heading === 'Krótko x' ? 'Krótko' : long;
    const chunks = stored.chunks.map((chunk: Chunk) =>
      chunk.heading === target ? { ...chunk, heading, headings: [heading] } : chunk,
    );
    writeFileSync(path, JSON.stringify({ ...stored, chunks }));
    expect(() => readSnapshot(root, config)).toThrow('index is invalid');
  }
});
