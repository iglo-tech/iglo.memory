import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { dogfoodQuestions } from '@/scripts/retrieval-eval/abstention-recall-data';

const root = join(import.meta.dir, '../docs/evaluation/dogfood-pl');
async function notes(layout: string) {
  const directory = join(root, layout, '.agent/knowledge');
  const files = readdirSync(directory).filter((name) => name.endsWith('.md'));
  return Promise.all(files.map((name) => Bun.file(join(directory, name)).text()));
}

test('dog-food questions are well formed and their evidence is unambiguous', async () => {
  const questions = await dogfoodQuestions();
  const layouts = { notes: await notes('notes'), 'notes-flat': await notes('notes-flat') };
  expect(new Set(questions.map((q) => q.id)).size).toBe(questions.length);
  for (const q of questions) {
    expect(typeof q.id === 'string' && /^[a-z][a-z0-9-]*$/.test(q.id)).toBe(true);
    expect(typeof q.query === 'string' && q.query.trim().length > 0).toBe(true);
    expect(typeof q.slice === 'string' && q.slice.length > 0).toBe(true);
    if (!q.answerable) {
      expect(q.evidence).toBeUndefined();
      continue;
    }
    expect(q.answerable).toBe(true);
    expect(q.evidence?.length).toBeGreaterThan(0);
    for (const [layout, texts] of Object.entries(layouts))
      for (const snippet of q.evidence!) {
        const occurrences = texts.reduce((n, text) => n + text.split(snippet).length - 1, 0);
        expect({ id: q.id, layout, snippet, occurrences }).toEqual({
          id: q.id,
          layout,
          snippet,
          occurrences: 1,
        });
      }
  }
});
