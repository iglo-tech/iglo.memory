import { expect, test } from 'bun:test';
import { matchedTerms, type Capture } from '@/scripts/retrieval-eval/abstention-capture';
import { rowsOf, VETOES } from '@/scripts/retrieval-eval/abstention-veto-fit';
import { queryTerms } from '@/src/lexical';
import { classify } from '@/scripts/retrieval-eval/expansion-screen';
import { counts, fit } from '@/scripts/retrieval-eval/variant-fit';
import { displayed, PRODUCT_RULE } from '@/scripts/retrieval-eval/variant-report';
import { variantOptions } from '@/scripts/retrieval-eval/proposal-observation';
import { EXPANSION_MODEL } from '@/src/config';

const chat = (content: string, finish = 'stop', model = 'vendor/model') => ({
  model,
  choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content } }],
});

test('the screen classifies each response the way the product parser sees it', () => {
  const query = 'What does `--frozen` do?';
  const ok = classify(
    chat(
      JSON.stringify({
        lex: ['`--frozen` flag', 'frozen flag'],
        vec: ['what --frozen does'],
        hyde: [],
      }),
    ),
    query,
    'vendor/model',
  );
  // 'frozen flag' loses the literal and is dropped, as search would drop it.
  expect(ok).toMatchObject({ outcome: 'ok', dropped: 1, kept: 2 });
  const long = classify(
    chat(JSON.stringify({ lex: ['--frozen a', '--frozen b', '--frozen c'], vec: [], hyde: [] })),
    query,
    'vendor/model',
  );
  expect(long).toMatchObject({ outcome: 'maxItems', detail: 'lex 3', clippedDropped: 0 });
  expect(long.expansion?.lex).toEqual(['--frozen a', '--frozen b']);
  expect(classify(chat('not json'), query, 'vendor/model')).toMatchObject({ outcome: 'schema' });
  expect(classify(chat('{}', 'length'), query, 'vendor/model')).toMatchObject({
    outcome: 'envelope',
    detail: 'finish_reason length',
  });
  expect(classify(chat('{"a":1}'), query, 'vendor/model')).toMatchObject({
    outcome: 'schema',
    detail: 'shape',
  });
});

function capture(id: string, query: string, top: number, cosine: number, rerankOff = false) {
  const candidates = [top, top - 0.2, 0.1].map((rerank, i) => ({
    passageId: `${id}-${i}`,
    source: 'a.md',
    startLine: 1,
    endLine: 2,
    rerank,
    cosine,
    vectorRank: null,
    lexicalRank: null,
    lexicalScore: null,
  }));
  return {
    id,
    project: 'p',
    query,
    failed: null,
    knownCost: 0,
    unknownCosts: 0,
    variant: rerankOff ? { rerankModel: null } : {},
    expansion: null,
    topCosine: cosine,
    cosineMean: 0,
    cosineSd: 0,
    topLexical: null,
    candidates,
    results: candidates.map((c) => ({
      passageId: c.passageId,
      source: c.source,
      snippet: '',
      snippetSpan: { start: 0, end: 1, startLine: 1, endLine: 1 },
    })),
  } as Capture;
}

test('captures are displayed under any rule without searching again', () => {
  // Lift 0.2 clears the rule; the cutoff (0.4355) keeps the top two.
  expect(displayed(capture('a', 'which port', 0.8, 0.6), PRODUCT_RULE)).toHaveLength(2);
  // Lift 0.01 and below the confident score: abstain.
  expect(displayed(capture('b', 'which port', 0.61, 0.6), PRODUCT_RULE)).toEqual([]);
  // An open question needs only the open lift.
  expect(displayed(capture('c', 'how do I deploy', 0.61, 0.6), PRODUCT_RULE)).toHaveLength(1);
  // From the topic score up, open and permission questions need no lift.
  expect(displayed(capture('f', 'can I deploy', 0.61, 0.66), PRODUCT_RULE)).toHaveLength(1);
  expect(displayed(capture('h', 'how do I deploy', 0.61, 0.75), PRODUCT_RULE)).toHaveLength(1);
  expect(displayed(capture('i', 'how do I deploy', 0.6, 0.75), PRODUCT_RULE)).toEqual([]);
  expect(displayed(capture('g', 'can I deploy', 0.55, 0.6), PRODUCT_RULE)).toEqual([]);
  expect(
    displayed(capture('d', 'which port', 0.61, 0.6), { minimumScore: 0, abstention: null }),
  ).toHaveLength(3);
  // Rerank off: the fused order stands, with no cutoff and no abstention.
  expect(displayed(capture('e', 'which port', 0.5, 0.6, true), PRODUCT_RULE)).toHaveLength(3);
});

test('a judged capture shows the quoted passages first', () => {
  // Lift 0.01: abstains, in the judge's grey zone. Only the top passage
  // (0.61) is above the cutoff; the second (0.41) is below it.
  const judgedCapture = (status: 'answered' | 'not_answered', answering: string[]): Capture => ({
    ...capture('j', 'which port', 0.61, 0.6),
    judge: {
      model: 'm',
      effort: 'none',
      status,
      answering,
      unquoted: 0,
      passages: 3,
      ms: 1,
      spentUsd: 0,
    },
  });
  const ids = (status: 'answered' | 'not_answered', answering: string[]) =>
    displayed(judgedCapture(status, answering), PRODUCT_RULE).map((r) => r.passageId);
  expect(ids('answered', ['j-1'])).toEqual(['j-1', 'j-0']);
  // Quoted passages keep rerank order among themselves.
  expect(ids('answered', ['j-1', 'j-0'])).toEqual(['j-0', 'j-1']);
  expect(ids('answered', ['j-0'])).toEqual(['j-0']);
  expect(ids('not_answered', [])).toEqual([]);
});

test('the fit separates answerable and unsupported questions on a new score scale', () => {
  const row = (id: string, answerable: boolean, top: number, cos: number) => ({
    set: 's',
    id,
    answerable,
    kind: 'specific' as const,
    top,
    cos,
  });
  // A compressed scale (cohere-like): answers lift well above the cosine.
  const rows = [
    row('a1', true, 0.3, 0.6),
    row('a2', true, 0.25, 0.55),
    row('a3', true, 0.2, 0.5),
    row('u1', false, 0.05, 0.6),
    row('u2', false, 0.04, 0.5),
  ];
  const params = fit(rows);
  expect(counts(rows, params)).toMatchObject({ answerableEmpty: [], unsupportedNonempty: [] });
  expect(params.confident).toBe(0.06);
});

test('an expansion effort variant sends that effort with the product model', async () => {
  let sent: { model?: string; reasoning?: { effort?: string } } = {};
  const request = Object.assign(
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response('{}', { status: 500 });
    },
    { preconnect: fetch.preconnect },
  );
  const { expansion } = variantOptions({ expansionEffort: 'none' });
  await expect(
    expansion!('question', 'key', { deadline: performance.now() + 10_000 }, request),
  ).rejects.toThrow();
  expect(sent.model).toBe(EXPANSION_MODEL);
  expect(sent.reasoning?.effort).toBe('none');
});

test('captures count the question terms each passage holds, as a word or a stem', () => {
  const chunk = {
    passageId: 'p',
    source: '.agent/knowledge/lumo-serwery.md',
    headings: ['Serwery'],
    heading: 'Serwery',
    text: '- deploy po merge do main\n- ssh tylko przez Tailscale',
    start: 0,
    end: 1,
    startLine: 1,
    endLine: 3,
    chunkHash: 'h',
  };
  // logować: absent; ssh: a word; serwery: the heading; deployować: the stem.
  const terms = queryTerms('jak się logować po ssh na serwery i deployować');
  expect(terms).toEqual(['logować', 'ssh', 'serwery', 'deployować']);
  expect(matchedTerms(chunk, terms)).toBe(3);
});

test('the veto fit lists only abstained questions above the cutoff', () => {
  const rich = (c: Capture, rank: number) => {
    c.candidates[0]!.vectorRank = rank;
    c.candidates[0]!.lexicalRank = rank;
    c.candidates[0]!.matchedTerms = 2;
    c.contentTerms = 2;
    return c;
  };
  const captures = [
    rich(capture('answered', 'which port', 0.8, 0.6), 1),
    rich(capture('kept-out', 'which port', 0.61, 0.6), 1),
    rich(capture('near-miss', 'which version', 0.6, 0.6), 1),
    rich(capture('below', 'which port', 0.4, 0.6), 1),
  ];
  const labels = new Map([
    ['answered', true],
    ['kept-out', true],
    ['near-miss', false],
    ['below', true],
  ]);
  const rows = rowsOf('s', captures, labels);
  expect(rows.map((r) => r.id)).toEqual(['kept-out', 'near-miss']);
  // A rank veto would answer the one and leak the other.
  const [, rank1] = VETOES[0]!;
  expect(rows.filter(rank1).map((r) => r.id)).toEqual(['kept-out', 'near-miss']);
});
