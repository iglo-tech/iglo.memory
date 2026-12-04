// `get` returns the stored passage behind a search result's passageId: the
// whole text, which a 400-code-point snippet can cut, and its coordinates. It
// reads the snapshot only (docs/decisions.md, "get <passageId> returns the
// stored passage").
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '@/src/config';
import { describeError } from '@/src/errors';
import { get } from '@/src/get';
import { prepare } from '@/src/prepare';
import { search } from '@/src/search';
import { readSnapshot } from '@/src/store';
import { cleanup, cli, fixture, repository } from '@/test/helpers';

afterEach(cleanup);

const config: Config = {
  project: 'fixture',
  embedding: { model: 'openai/text-embedding-3-small' },
};
const QUESTION = 'jak rotować tokeny';
// Long enough that search shows only a window of it.
const ROTATION =
  'Tokeny odświeżania rotujemy przy każdym użyciu. ' +
  Array.from({ length: 30 }, (_, i) => `Krok ${i + 1}: sprawdź podpis i datę.`).join(' ') +
  ' Warunek końcowy: stary token unieważnij dopiero po zapisaniu nowego.';
const NOTE = `# Auth\n\n## Rotacja\n${ROTATION}\n\n## Lista\n- pierwszy punkt\n- drugi punkt\n- trzeci punkt\n\n# Kawa\nV60, 15 g na 250 ml\n`;
const embedding = async (inputs: string[]) =>
  inputs.map((input) => (input.endsWith(QUESTION) || input.includes('rotujemy') ? [1, 0] : [0, 1]));
const noCredential = () => 'fixture';

async function prepared(note = NOTE) {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  writeFileSync(join(root, '.agent/knowledge/auth.md'), note);
  await prepare(root, config, embedding, noCredential);
  return root;
}
async function failure(operation: Promise<unknown>) {
  try {
    await operation;
  } catch (error) {
    return describeError(error);
  }
  throw new Error('unexpected success');
}
const passageWith = (root: string, text: string) =>
  readSnapshot(root, config).chunks.find((chunk) => chunk.text.includes(text))!;

test('get returns the whole stored passage behind a cut search snippet', async () => {
  const root = await prepared();
  const searched = await search(root, config, QUESTION, embedding, noCredential, {
    abstention: null,
    judging: null,
    reranking: async (_query, documents) =>
      documents
        .map((document, index) => ({ index, score: document.includes('rotujemy') ? 0.9 : 0.1 }))
        .sort((a, b) => b.score - a.score || a.index - b.index),
  });
  const [top] = searched.results;
  expect(top!.heading).toBe('Rotacja');
  expect(top!.snippet).not.toContain('Warunek końcowy');
  const result = await get(root, config, [top!.passageId]);
  const snapshot = readSnapshot(root, config);
  expect(result.preparedAt).toBe(snapshot.preparedAt);
  expect(result.passages).toHaveLength(1);
  const [passage] = result.passages;
  expect(passage).toMatchObject({
    passageId: top!.passageId,
    source: '.agent/knowledge/auth.md',
    heading: 'Rotacja',
    headings: ['Auth', 'Rotacja'],
    startLine: top!.startLine,
    endLine: top!.endLine,
  });
  expect(passage!.text).toContain(ROTATION);
  // The span is the passage's place in the note, character for character.
  const characters = Array.from(NOTE);
  expect(characters.slice(passage!.span.start, passage!.span.end).join('')).toBe(passage!.text);
  expect(passage!.span.startLine).toBe(passage!.startLine);
  expect(passage!.span.startColumn).toBe(1);
});

test('a passage of list items comes back whole; item IDs are not passage IDs', async () => {
  const root = await prepared();
  const list = passageWith(root, 'drugi punkt');
  const [passage] = (await get(root, config, [list.passageId])).passages;
  for (const item of ['pierwszy punkt', 'drugi punkt', 'trzeci punkt'])
    expect(passage!.text).toContain(item);
  // Search folds an item into its passage, so it never returns an item's ID.
  const item = readSnapshot(root, config).items.find((unit) => unit.parent === list.passageId)!;
  expect(item).toBeDefined();
  expect(await failure(get(root, config, [item.passageId]))).toMatchObject({
    code: 'PASSAGE_NOT_FOUND',
    reason: 'unknown_id',
    passageIds: [item.passageId],
    retryable: false,
  });
});

test('several IDs: in the order asked, each once; one unknown ID fails the call', async () => {
  const root = await prepared();
  const rotation = passageWith(root, 'rotujemy').passageId;
  const coffee = passageWith(root, 'V60').passageId;
  const result = await get(root, config, [coffee, rotation, coffee]);
  expect(result.passages.map((passage) => passage.passageId)).toEqual([coffee, rotation]);
  const unknown = 'sha256:' + '0'.repeat(64);
  const error = await failure(get(root, config, [rotation, unknown]));
  expect(error).toMatchObject({
    code: 'PASSAGE_NOT_FOUND',
    reason: 'unknown_id',
    passageIds: [unknown],
  });
  expect(error.action).toContain('search again');
});

test('a malformed ID is rejected without being echoed', async () => {
  const root = await prepared();
  for (const id of ['DUMMY_SECRET', 'sha256:ABC', 'sha256:' + 'a'.repeat(63), '']) {
    const error = await failure(get(root, config, [id]));
    expect(error).toMatchObject({ code: 'PASSAGE_NOT_FOUND', reason: 'malformed_id' });
    expect(error).not.toHaveProperty('passageIds');
    expect(JSON.stringify(error)).not.toContain('DUMMY_SECRET');
  }
});

test('an ID from before a re-prepare of a changed note is not found', async () => {
  const root = await prepared();
  const before = passageWith(root, 'rotujemy').passageId;
  writeFileSync(
    join(root, '.agent/knowledge/auth.md'),
    NOTE.replace('Warunek końcowy', 'Nowy warunek'),
  );
  await prepare(root, config, embedding, noCredential);
  expect(await failure(get(root, config, [before]))).toMatchObject({
    code: 'PASSAGE_NOT_FOUND',
    reason: 'unknown_id',
  });
  const after = passageWith(root, 'rotujemy').passageId;
  expect(after).not.toBe(before);
  expect((await get(root, config, [after])).passages[0]!.text).toContain('Nowy warunek');
});

test('no index, or an empty one, is a structured error', async () => {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  const id = 'sha256:' + 'a'.repeat(64);
  expect(await failure(get(root, config, [id]))).toMatchObject({ code: 'INDEX_NOT_READY' });
  await prepare(root, config, embedding, noCredential);
  expect(await failure(get(root, config, [id]))).toMatchObject({ code: 'PASSAGE_NOT_FOUND' });
});

test('the CLI reads only the snapshot: no key, no network, no source file', async () => {
  const root = await prepared();
  const id = passageWith(root, 'rotujemy').passageId;
  // The note is gone and no key exists; a provider request would also fail.
  rmSync(join(root, '.agent/knowledge/auth.md'));
  const result = await cli(root, fixture(), ['get', id]);
  expect(result.exit).toBe(0);
  expect(result.value.passages[0].text).toContain(ROTATION);
  // And in process: a fetch that throws is never reached.
  const fetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = Object.assign(
    async () => {
      calls++;
      throw new Error('NETWORK_USED');
    },
    { preconnect: () => {} },
  );
  try {
    expect((await get(root, config, [id])).passages[0]!.text).toContain(ROTATION);
  } finally {
    globalThis.fetch = fetch;
  }
  expect(calls).toBe(0);
  const unknown = await cli(root, fixture(), ['get', 'sha256:' + 'b'.repeat(64)]);
  expect(unknown.exit).toBe(1);
  expect(unknown.value.error.code).toBe('PASSAGE_NOT_FOUND');
});
