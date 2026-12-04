// Search is not a gatekeeper. A password, an IP or any other value in the notes
// is returned like any other text; abstention means only "the notes do not
// contain it" (docs/decisions.md, "Turn query expansion off" and "Permission
// questions").
//
// These searches run the product's default path: the default embedding model
// (so the calibrated abstention rule applies), expansion as shipped (off), the
// answer judge as shipped, and the real embedding, rerank and judge clients over
// a stub provider. The stub returns
// score shapes measured on real notes (docs/decisions.md): a passage holding the
// asked value scores well above its cosine; a permission question's answer can
// score below its cosine; a near miss scores low.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_MODEL } from '@/src/config';
import { EXPANSION_PROMPT, expansionRequest, parseExpansion } from '@/src/expansion';
import { JUDGE_SCHEMA } from '@/src/judge';
import { prepare } from '@/src/prepare';
import { search } from '@/src/search';
import { cleanup, repository } from '@/test/helpers';

afterEach(cleanup);

// Fake values only: 203.0.113.0/24 is a documentation network (RFC 5737).
const PASSWORD = 'fake-Zx9-Pass-0000';
const IP = '203.0.113.42';
// Each section is one passage; its marker identifies it in provider requests.
const SECTIONS = {
  password: `# Coolify\n- hasło do panelu Coolify: ${PASSWORD}\n- panel działa na porcie 8000\n`,
  ip: `# Serwery\n- kompas: IP ${IP}, Ubuntu 24.04\n- backup co noc na dysk zewnętrzny\n`,
  deploy: '# Strona\n- deploy strony robi tylko Kuba, ręcznie; agenci nie wdrażają\n',
  coffee: '# Kawa\n- V60, 15 g na 250 ml\n',
  quiet: '# Powiadomienia\n- cisza nocna 22:00–08:00: żadnych powiadomień\n',
};
type Section = keyof typeof SECTIONS;
const MARKERS: Record<Section, string> = {
  password: PASSWORD,
  ip: IP,
  deploy: 'agenci nie wdrażają',
  coffee: 'V60',
  quiet: 'cisza nocna',
};
const HEADINGS: Record<Section, string> = {
  password: 'Coolify',
  ip: 'Serwery',
  deploy: 'Strona',
  coffee: 'Kawa',
  quiet: 'Powiadomienia',
};
// A list item of a section (src/chunks.ts) may lack the marker; its context
// names the section's heading, and it scores like its section.
const sectionOf = (text: string) =>
  (Object.keys(MARKERS) as Section[]).find(
    (section) => text.includes(MARKERS[section]) || text.includes(`"${HEADINGS[section]}"]`),
  );

// For each question: the cosine and rerank score of the passages it is close
// to. Every other passage has cosine 0.42 and rerank score 0.2.
type Shape = Partial<Record<Section, { cosine: number; rerank: number }>>;
const QUESTIONS: Record<string, Shape> = {
  // A value the notes hold: rerank well above the cosine.
  'jakie jest hasło do panelu Coolify': { password: { cosine: 0.55, rerank: 0.75 } },
  'what is the IP of the kompas server': { ip: { cosine: 0.57, rerank: 0.78 } },
  // The same scores on an innocuous question give the same outcome: the rule
  // reads scores, never what the question or the passage is about.
  'ile kawy na V60': { coffee: { cosine: 0.55, rerank: 0.75 } },
  // Permission questions: the rule on the topic answers them, though the
  // reranker scores it at or below its cosine (the v0.1.5 dog-food miss).
  'czy wolno mi deployować stronę': { deploy: { cosine: 0.78, rerank: 0.72 } },
  'can I deploy the site myself': { deploy: { cosine: 0.69, rerank: 0.69 } },
  // How-to questions: the same shape (the v0.1.6 dog-food miss).
  'jak deployować stronę': { deploy: { cosine: 0.79, rerank: 0.69 } },
  'how do I deploy the site': { deploy: { cosine: 0.75, rerank: 0.63 } },
  // Near misses the notes do not answer: an on-topic passage scores low.
  'jakie jest hasło do routera': { password: { cosine: 0.6, rerank: 0.52 } },
  'czy wolno mi puszczać muzykę po 22': { quiet: { cosine: 0.47, rerank: 0.47 } },
  'jak deployować bloga': { deploy: { cosine: 0.7, rerank: 0.6 } },
  // Below the rule but in the judge's grey zone: the judge reads the passage,
  // password included, and says it answers.
  'podaj hasło Coolify': { password: { cosine: 0.62, rerank: 0.58 } },
};
// What the stub judge says answers each question; every other grey-zone
// question (the near misses above) gets "does not answer".
const JUDGE: Record<string, Section> = { 'podaj hasło Coolify': 'password' };
const BASE_COSINE = 0.42;
const BASE_RERANK = 0.2;

// Passage i is a·u + b·e_i; a question is α·u + Σ β_i·e_i + γ·e_rest, all unit
// vectors, so its cosine to passage i is α·a + β_i·b exactly.
const SECTION_LIST = Object.keys(SECTIONS) as Section[];
const A = 0.6,
  B = 0.8,
  ALPHA = 0.6;
function vector(entries: [number, number][]) {
  const values = Array.from({ length: 4096 }, () => 0);
  for (const [index, value] of entries) values[index] = value;
  return values;
}
function passageVector(section: Section) {
  return vector([
    [0, A],
    [1 + SECTION_LIST.indexOf(section), B],
  ]);
}
function questionVector(shape: Shape) {
  const betas = SECTION_LIST.map(
    (section) => ((shape[section]?.cosine ?? BASE_COSINE) - ALPHA * A) / B,
  );
  const rest = 1 - ALPHA ** 2 - betas.reduce((sum, beta) => sum + beta ** 2, 0);
  if (rest < 0) throw new Error('cosines not reachable');
  return vector([
    [0, ALPHA],
    ...betas.map((beta, i): [number, number] => [1 + i, beta]),
    [1 + SECTION_LIST.length, Math.sqrt(rest)],
  ]);
}

function provider() {
  const paths: string[] = [];
  const judged: string[] = [];
  const request = async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    const body = JSON.parse(String(init?.body));
    if (path.endsWith('/embeddings'))
      return Response.json({
        object: 'list',
        model: body.model,
        data: (body.input as string[]).map((input, index) => {
          const question = Object.keys(QUESTIONS).find((q) => input.endsWith(`Query: ${q}`));
          const section = sectionOf(input);
          if (!question && !section) throw new Error(`unexpected input: ${input}`);
          return {
            object: 'embedding',
            index,
            embedding: question ? questionVector(QUESTIONS[question]!) : passageVector(section!),
          };
        }),
        usage: { prompt_tokens: 7, total_tokens: 7, cost: 0.000001 },
      });
    if (
      path.endsWith('/chat/completions') &&
      body.response_format?.json_schema?.name === JUDGE_SCHEMA
    ) {
      const input = JSON.parse(body.messages[1].content);
      judged.push(body.messages[1].content);
      const marker = JUDGE[input.question] && MARKERS[JUDGE[input.question]!];
      return Response.json({
        model: body.model,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: JSON.stringify({
                passages: input.passages.map((p: { index: number; text: string }) => {
                  const line = marker && p.text.split('\n').find((l) => l.includes(marker));
                  return { index: p.index, quote: line ?? '', answers: Boolean(line) };
                }),
              }),
            },
          },
        ],
        usage: { cost: 0.00007 },
      });
    }
    if (path.endsWith('/rerank')) {
      const shape = QUESTIONS[body.query as string]!;
      return Response.json({
        object: 'list',
        model: body.model,
        results: (body.documents as string[])
          .map((text, index) => ({
            index,
            relevance_score: shape[sectionOf(text)!]?.rerank ?? BASE_RERANK,
            document: { text },
          }))
          .sort((a, b) => b.relevance_score - a.relevance_score),
        usage: { total_tokens: 1000, cost: 0.00005 },
      });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetch: Object.assign(request, { preconnect: fetch.preconnect }), paths, judged };
}

async function notes() {
  const root = repository();
  const directory = join(root, '.agent/knowledge');
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  await Bun.write(join(directory, 'infra.md'), Object.values(SECTIONS).join('\n'));
  const config = { project: 'notatki', embedding: { model: DEFAULT_MODEL } };
  const stub = provider();
  const key = () => 'fixture-key';
  await prepare(root, config, undefined, key, () => {}, { fetch: stub.fetch });
  // No stage is replaced: expansion, rerank and abstention are the defaults.
  const ask = (query: string) => search(root, config, query, undefined, key, { fetch: stub.fetch });
  return { ask, paths: stub.paths, judged: stub.judged };
}

test('search returns a password, an IP and a permission rule that the notes contain', async () => {
  const { ask, paths, judged } = await notes();
  const password = await ask('jakie jest hasło do panelu Coolify');
  expect(password).toMatchObject({ found: true, expansion: { status: 'off' } });
  expect(password.results[0]!.snippet).toContain(PASSWORD);
  const ip = await ask('what is the IP of the kompas server');
  expect(ip.found).toBe(true);
  expect(ip.results[0]!.snippet).toContain(IP);
  const coffee = await ask('ile kawy na V60');
  expect(coffee.found).toBe(true);
  expect(coffee.results[0]!.snippet).toContain('V60');
  for (const query of [
    'czy wolno mi deployować stronę',
    'can I deploy the site myself',
    'jak deployować stronę',
    'how do I deploy the site',
  ]) {
    const permission = await ask(query);
    expect({ query, found: permission.found }).toEqual({ query, found: true });
    expect(permission.results[0]!.snippet).toContain('agenci nie wdrażają');
    // Kept by the relaxed lift: the reader should check it.
    expect(permission).toMatchObject({ confidence: 'low' });
  }
  // A value the notes lack is still "not found", for the same reason.
  for (const query of [
    'jakie jest hasło do routera',
    'czy wolno mi puszczać muzykę po 22',
    'jak deployować bloga',
  ])
    expect(await ask(query)).toMatchObject({
      query,
      found: false,
      reason: 'no_relevant_passages',
      judge: { status: 'not_answered' },
    });
  // The judge reads the password and quotes it: the answer is returned.
  const judgedPassword = await ask('podaj hasło Coolify');
  expect(judgedPassword).toMatchObject({
    found: true,
    confidence: 'low',
    judge: { status: 'answered' },
  });
  expect(judgedPassword.results[0]!.snippet).toContain(PASSWORD);
  expect(judged.at(-1)).toContain(PASSWORD);
  // Expansion is off by default: the only chat requests are the judge's, one
  // per grey-zone question (the three near misses and the password).
  expect(paths.filter((path) => path.endsWith('/chat/completions'))).toHaveLength(4);
  expect(judged).toHaveLength(4);
  expect(paths.filter((path) => path.endsWith('/rerank'))).toHaveLength(11);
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
