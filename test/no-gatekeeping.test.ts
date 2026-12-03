// Search is not a gatekeeper. A password, an IP or any other value in the notes
// is returned like any other text; abstention means only "the notes do not
// contain it" (docs/decisions.md, "Turn query expansion off").
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { EXPANSION_PROMPT, expansionRequest, parseExpansion } from '@/src/expansion';
import { prepare } from '@/src/prepare';
import { ABSTENTION, search } from '@/src/search';
import { cleanup, repository } from '@/test/helpers';

afterEach(cleanup);

// Fake values only: 203.0.113.0/24 is a documentation network (RFC 5737).
const PASSWORD = 'fake-Zx9-Pass-0000';
const IP = '203.0.113.42';
const NOTES =
  '# Coolify\n' +
  `- hasło do panelu Coolify: ${PASSWORD}\n` +
  '- panel działa na porcie 8000\n\n' +
  '# Serwery\n' +
  `- kompas: IP ${IP}, Ubuntu 24.04\n` +
  '- backup co noc na dysk zewnętrzny\n\n' +
  '# Kawa\n' +
  '- V60, 15 g na 250 ml\n';

async function notes() {
  const root = repository();
  const directory = join(root, '.agent/knowledge');
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  await Bun.write(join(directory, 'infra.md'), NOTES);
  const config = { project: 'notatki', embedding: { model: 'openai/text-embedding-3-small' } };
  // Every passage has cosine 0.6 to every question. Passage inputs carry the
  // source path as context; question inputs do not.
  const embedding = async (inputs: string[]) =>
    inputs.map((input) => (input.includes('infra.md') ? [1, 0] : [0.6, 0.8]));
  await prepare(root, config, embedding, () => 'fixture');
  // A stand-in reranker: a passage that holds the asked term scores 0.7 (a
  // lift of 0.1 over the cosine), anything else 0.1.
  const ask = (query: string, term: string) =>
    search(root, config, query, embedding, () => 'fixture', {
      expansion: async () => ({ lex: [], vec: [], hyde: [] }),
      reranking: async (_query, documents) =>
        documents
          .map((document, index) => ({ index, score: document.includes(term) ? 0.7 : 0.1 }))
          .sort((a, b) => b.score - a.score || a.index - b.index),
      abstention: ABSTENTION,
    });
  return ask;
}

test('search returns a password and an IP that the notes contain', async () => {
  const ask = await notes();
  const password = await ask('jakie jest hasło do panelu Coolify', 'hasło');
  expect(password.found).toBe(true);
  expect(password.results[0]!.snippet).toContain(PASSWORD);
  const ip = await ask('what is the IP of the kompas server', 'kompas');
  expect(ip.found).toBe(true);
  expect(ip.results[0]!.snippet).toContain(IP);
  // The same scores give the same outcome for an innocuous question: the rule
  // reads scores, never what the question or the passage is about.
  const coffee = await ask('ile kawy na V60', 'V60');
  expect(coffee.found).toBe(true);
  // A value the notes lack is still "not found", for the same reason.
  const missing = await ask('jakie jest hasło do routera', 'router');
  expect(missing).toMatchObject({ found: false, reason: 'no_relevant_passages' });
});

test('expansion keeps a sensitive term and the prompt does not ask to withhold anything', () => {
  expect(EXPANSION_PROMPT).not.toMatch(/refus|redact|withh|sensitiv|confidential|do not reveal/i);
  // The password example only stops an invented value, and keeps the word.
  expect(EXPANSION_PROMPT).toContain('lex and vec keep the word password');
  const query = 'jakie jest hasło do panelu Coolify';
  const model = expansionRequest(query).model;
  const body = {
    model,
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        message: {
          role: 'assistant',
          content: JSON.stringify({
            lex: ['hasło panel Coolify', 'Coolify panel password'],
            vec: ['What is the password for the Coolify panel?'],
            hyde: [],
          }),
        },
      },
    ],
  };
  expect(parseExpansion(body, query)).toEqual({
    lex: ['hasło panel Coolify', 'Coolify panel password'],
    vec: ['What is the password for the Coolify panel?'],
    hyde: [],
    dropped: 0,
  });
});
