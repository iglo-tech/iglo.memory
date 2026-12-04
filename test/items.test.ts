// List items and table rows as passages of their own (docs/decisions.md, "Index
// list items and table rows"). All notes here are synthetic.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chunkItems, chunkSource, formattedInput } from '@/src/chunks';
import { prepare } from '@/src/prepare';
import { excerpt } from '@/src/presentation';
import { ABSTENTION, fuseCandidates, guaranteedPassages, rerankPool, search } from '@/src/search';
import { indexPath, readSnapshot } from '@/src/store';
import { cleanup, repository, schema3Index } from '@/test/helpers';

afterEach(cleanup);

const items = (markdown: string, source = '.agent/knowledge/n.md') =>
  chunkSource('p', source, markdown).chunks.flatMap((chunk) => chunkItems('p', chunk));

test('each list item and table row becomes an item with its lines and lead', () => {
  const markdown =
    '# Projekt\n\nWstęp.\n\n## Deploy\n' +
    '- Deploy po merge do main\n  robi to CI\n' +
    '- Rollback ręcznie\n' +
    '  - tylko z panelu\n' +
    '1. Numerowany krok\n\n' +
    '| Host | Rola |\n|---|---|\n| kompas | backup |\n| sowa | dns |\n\n' +
    '```\n- not an item\n```\n';
  const found = items(markdown);
  expect(found.map((item) => [item.startLine, item.endLine, item.lead, item.text])).toEqual([
    [6, 7, '', '- Deploy po merge do main\n  robi to CI'],
    [8, 8, '', '- Rollback ręcznie'],
    [9, 9, '- Rollback ręcznie\n', '  - tylko z panelu'],
    [10, 10, '', '1. Numerowany krok'],
    [14, 14, '| Host | Rola |\n', '| kompas | backup |'],
    [15, 15, '| Host | Rola |\n', '| sowa | dns |'],
  ]);
  const characters = Array.from(markdown);
  for (const item of found) {
    // Lossless coordinates inside the parent passage, and the breadcrumb.
    expect(characters.slice(item.start, item.end).join('')).toBe(item.text);
    expect(item.headings).toEqual(['Projekt', 'Deploy']);
    expect(item.passageId).not.toBe(item.parent);
    expect(item.chunkHash).toBe(
      'sha256:' + new Bun.CryptoHasher('sha256').update(formattedInput('p', item)).digest('hex'),
    );
    expect(formattedInput('p', item)).toEndWith(item.lead + item.text);
  }
});

test('a passage with one item, frontmatter lists and thematic breaks yield none', () => {
  expect(items('# A\n- only one bullet\n\nprose\n')).toEqual([]);
  expect(items('---\ntags:\n- a\n- b\n---\n# T\ntext\n')).toEqual([]);
  expect(items('# A\n* * *\n- one\n')).toEqual([]);
  // One character of content is enough; a bare marker or punctuation is not,
  // and a passage left with one item after that gets none.
  expect(items('# A\n- A\n- 5\n1. X\n').map((item) => item.text)).toEqual(['- A', '- 5', '1. X']);
  expect(items('# A\n- A\n- !!!\n')).toEqual([]);
  // Deterministic: the store derives items again when it reads a snapshot.
  const markdown = '# A\n- one\n- two\n';
  expect(items(markdown)).toEqual(items(markdown));
});

async function notes(markdown: string) {
  const root = repository();
  const directory = join(root, '.agent/knowledge');
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  await Bun.write(join(directory, 'notes.md'), markdown);
  const config = { project: 'fixture', embedding: { model: 'openai/text-embedding-3-small' } };
  const embedded: string[] = [];
  const embedding = async (inputs: string[]) => {
    embedded.push(...inputs);
    return inputs.map(() => [1, 0]);
  };
  return { root, config, embedding, embedded };
}

test('prepare stores items; an older index fails search clearly until prepare rebuilds it', async () => {
  const { root, config, embedding, embedded } = await notes(
    '# Deploy\n- Deploy po merge\n- Rollback ręcznie\n\n# Inne\nProza.\n',
  );
  const first = await prepare(root, config, embedding, () => 'fixture');
  expect(first).toMatchObject({ chunks: 2, items: 2, embeddedVectors: 4 });
  const snapshot = readSnapshot(root, config);
  expect(snapshot.schemaVersion).toBe(4);
  expect(snapshot.items.map((item) => item.text)).toEqual([
    '- Deploy po merge',
    '- Rollback ręcznie',
  ]);
  // On disk an item keeps only what its passage cannot give back.
  const path = join(indexPath(root), 'snapshot.json');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  expect(Object.keys(stored.items[0]).sort()).toEqual(['passageId', 'vector', 'vectorHash']);
  // A tampered item is invalid, not silently used.
  writeFileSync(path, JSON.stringify({ ...stored, items: [stored.items[1], stored.items[0]] }));
  expect(() => readSnapshot(root, config)).toThrow('invalid');
  // An older index is incompatible: search says to prepare. A schema-3 index
  // (v0.1.10 and earlier) keeps each vector in its own file, with a receipt.
  writeFileSync(path, JSON.stringify(stored));
  schema3Index(root, config);
  await expect(
    search(root, config, 'deploy', embedding, () => 'fixture', {
      reranking: async () => [],
    }),
  ).rejects.toMatchObject({ code: 'INDEX_INCOMPATIBLE' });
  // So is a schema-2 snapshot (before items).
  const { items: _items, itemLexical: _lexical, ...older } = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...older, schemaVersion: 2 }));
  await expect(
    search(root, config, 'deploy', embedding, () => 'fixture', {
      reranking: async () => [],
    }),
  ).rejects.toMatchObject({ code: 'INDEX_INCOMPATIBLE' });
  // prepare rebuilds it and reuses every stored vector: nothing is embedded.
  embedded.length = 0;
  const progress: string[] = [];
  const rebuilt = await prepare(
    root,
    config,
    embedding,
    () => 'fixture',
    (m) => progress.push(m),
  );
  expect(rebuilt).toMatchObject({ items: 2, reusedVectors: 4, embeddedVectors: 0 });
  expect(embedded).toEqual([]);
  expect(progress[0]).toContain('rebuilding');
  expect(readSnapshot(root, config).items).toHaveLength(2);
  // The rebuilt index packs every vector; their staged files are gone.
  expect(readdirSync(join(indexPath(root), 'vectors'))).toEqual([]);
  expect(readdirSync(indexPath(root)).filter((name) => name.endsWith('.pack'))).toHaveLength(1);
});

test('an item and its passage are one result whose excerpt shows the item', async () => {
  const filler = Array.from(
    { length: 15 },
    (_, i) => `- Notatka ${i}: zwykły wpis bez znaczenia`,
  ).join('\n');
  const markdown = `# Zasady\n${filler}\n- Deploy po merge do main robi CI\n${filler}\n`;
  const { root, config, embedding } = await notes(markdown);
  await prepare(root, config, embedding, () => 'fixture');
  const snapshot = readSnapshot(root, config);
  expect(snapshot.chunks.length).toBeGreaterThan(0);
  let sent: string[] = [];
  // No word of the question is in the note, so only the item can move the
  // snippet off the passage's first window.
  const result = await search(root, config, 'kiedy jest wydanie', embedding, () => 'fixture', {
    minimumScore: 0.3,
    abstention: null,
    reranking: async (_query, documents) => {
      sent = documents;
      // The focused item outscores its diluted passage.
      return documents
        .map((document, index) => ({
          index,
          score: document.endsWith('- Deploy po merge do main robi CI') ? 0.9 : 0.4,
        }))
        .sort((a, b) => b.score - a.score || a.index - b.index);
    },
  });
  expect(sent.length).toBeLessThanOrEqual(40);
  const top = result.results[0]!;
  const parent = snapshot.chunks.find((chunk) => chunk.passageId === top.passageId)!;
  expect(parent).toBeDefined();
  expect(top.snippet).toContain('Deploy po merge do main robi CI');
  expect(excerpt(snapshot, parent, 'kiedy jest wydanie').snippet).not.toContain('Deploy');
  // The passage is returned once, though its items were reranked too.
  expect(new Set(result.results.map((r) => r.passageId)).size).toBe(result.results.length);
  expect(
    result.results.every((r) => snapshot.chunks.some((c) => c.passageId === r.passageId)),
  ).toBe(true);
});

test('item scores rank results but abstention reads passage scores', async () => {
  const { root, config, embedding } = await notes(
    '# Cisza\n- Cisza nocna 22:00–08:00\n- Powiadomienia rano\n',
  );
  await prepare(root, config, embedding, () => 'fixture');
  // Every unit has cosine 1 here, so only the confident score (0.85) answers.
  const ask = (passage: number, item: number) =>
    search(root, config, 'czy wolno mi grać po 22', embedding, () => 'fixture', {
      abstention: ABSTENTION,
      reranking: async (_query, documents) =>
        documents
          .map((document, index) => ({
            index,
            score: document.endsWith('- Cisza nocna 22:00–08:00')
              ? item
              : document.includes('Powiadomienia rano\n')
                ? passage
                : 0.1,
          }))
          .sort((a, b) => b.score - a.score || a.index - b.index),
    });
  // The item alone would be confident; its passage is not, so search abstains.
  expect(await ask(0.5, 0.95)).toMatchObject({ found: false, reason: 'no_relevant_passages' });
  const answered = await ask(0.9, 0.95);
  expect(answered).toMatchObject({ found: true, confidence: 'high' });
  expect(answered.results).toHaveLength(1);
  expect(answered.results[0]!.snippet).toContain('Cisza nocna');
});

test('the pool keeps 32 passages and 8 items, and back-fills passages without items', () => {
  const unit = (id: string, parent?: string) =>
    ({ chunk: { passageId: id, ...(parent ? { parent } : {}) }, score: 1 }) as never;
  const passages = Array.from({ length: 40 }, (_, i) => unit(`p${i}`));
  const some = Array.from({ length: 20 }, (_, i) => unit(`i${i}`, 'p0'));
  const mixed = rerankPool(passages, some);
  expect(mixed).toHaveLength(40);
  expect(mixed.filter((c: { chunk: object }) => 'parent' in c.chunk)).toHaveLength(8);
  expect(rerankPool(passages, [])).toEqual(passages);
  expect(rerankPool(passages, some.slice(0, 3))).toHaveLength(40);
  // Few passages leave the free slots to items.
  expect(rerankPool(passages.slice(0, 10), some)).toHaveLength(30);
});

test('the pool keeps a passage only one list found, even when 32 passages fuse above it', () => {
  const chunk = (i: number) =>
    ({ source: 'n.md', start: i * 10, end: i * 10 + 5, passageId: `p${i}` }) as never;
  const list = (ids: number[]) => ids.map((i) => ({ chunk: chunk(i), score: 1 }));
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);
  const lists = { vector: list(range(40)), lexical: list([49, ...range(39)]) };
  const fused = fuseCandidates(lists);
  // BM25's first hit fuses below every passage both lists found.
  expect(fused.findIndex(({ chunk }) => chunk.passageId === 'p49')).toBe(39);
  const items = Array.from({ length: 8 }, (_, i) => ({
    chunk: { passageId: `i${i}`, parent: 'p0' },
    score: 1,
  })) as never[];
  const pool = rerankPool(fused, items, guaranteedPassages(lists));
  const ids = pool.map(({ chunk }) => chunk.passageId);
  expect(pool).toHaveLength(40);
  expect(ids).toContain('p49');
  expect(ids.filter((id) => id.startsWith('i'))).toHaveLength(8);
  // Every guaranteed passage is kept; passages stay in fused order.
  for (const id of guaranteedPassages(lists)) expect(ids).toContain(id);
  expect(ids.slice(0, 32)).toEqual(
    fused.map(({ chunk }) => chunk.passageId).filter((id) => ids.includes(id)),
  );
});

test('a focused excerpt keeps the usual window when it holds the item', () => {
  const markdown =
    '# A\n' + Array.from({ length: 40 }, (_, i) => `- wpis ${i} o czymś`).join('\n') + '\n';
  const root = chunkSource('p', '.agent/knowledge/a.md', markdown);
  const chunk = { ...root.chunks[0]!, vector: '', vectorHash: '' };
  const snapshot = {
    sources: [root.document],
    lexical: { count: 1, fields: { body: { terms: {} } } },
  } as never;
  const found = chunkItems('p', root.chunks[0]!);
  const first = found[0]!,
    late = found[35]!;
  const plain = excerpt(snapshot, chunk, 'x');
  expect(excerpt(snapshot, chunk, 'x', first)).toEqual(plain);
  const focused = excerpt(snapshot, chunk, 'x', late);
  expect(focused.snippet).toContain(late.text);
  expect(focused.snippetSpan.start).toBeLessThanOrEqual(late.start);
  expect(focused.snippetSpan.end).toBeGreaterThanOrEqual(late.end);
});
