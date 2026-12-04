/**
 * Can lexical or retrieval evidence overrule search abstention? Offline, no
 * provider calls: reads abstention-capture.ts output, which records each
 * candidate's vector rank, BM25 rank and score, and how many of the question's
 * content terms it holds (as a word or a stem).
 *
 * Usage:
 *   bun scripts/retrieval-eval/abstention-veto-fit.ts SET=CAPTURES.json@LABELS...
 *
 * LABELS is a `.jsonl` file of `{ id, answerable }` lines (the dog-food
 * questions, a private set) or a labels JSON file (`{ questions: [...] }`, as
 * retrieval-v2-heldout3-labels.json).
 *
 * Only questions that the shipped rule abstains on with a best rerank score at
 * or above the cutoff are eligible: an override keeps their results. Each
 * candidate veto is a test on the best-reranked passage, alone or limited to
 * question kinds (src/question.ts). It prints, per veto, the answerable
 * questions it would answer and the unsupported ones it would leak. The gates
 * this was run against: no new leak on the g set or on a private set, and
 * answerable questions left empty down to about zero.
 */
import { passageCandidates, type Capture } from '@/scripts/retrieval-eval/abstention-capture';
import { questionKind, type QuestionKind } from '@/src/question';
import { ABSTENTION, abstains, MINIMUM_SCORE } from '@/src/search';

type Row = {
  set: string;
  id: string;
  answerable: boolean;
  kind: QuestionKind;
  top: number;
  vectorRank: number | null;
  lexicalRank: number | null;
  /** BM25 score of the passage over the best BM25 score. */
  lexicalShare: number;
  /** Content terms of the question held by the passage, over all of them. */
  coverage: number;
};

async function labels(path: string): Promise<Map<string, boolean>> {
  const text = await Bun.file(path).text();
  const rows: { id: string; answerable: boolean }[] = path.endsWith('.jsonl')
    ? text
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line))
    : JSON.parse(text).questions;
  return new Map(rows.map((q) => [q.id, q.answerable]));
}

export function rowsOf(set: string, captures: Capture[], answerable: Map<string, boolean>): Row[] {
  const rows: Row[] = [];
  for (const c of captures) {
    const [top] = passageCandidates(c);
    if (c.failed || !top || !answerable.has(c.id)) continue;
    const kind = questionKind(c.query);
    if (top.rerank < MINIMUM_SCORE || !abstains(top.rerank, c.topCosine, ABSTENTION, kind))
      continue;
    rows.push({
      set,
      id: c.id,
      answerable: answerable.get(c.id)!,
      kind,
      top: top.rerank,
      vectorRank: top.vectorRank,
      lexicalRank: top.lexicalRank,
      lexicalShare: top.lexicalScore && c.topLexical ? top.lexicalScore / c.topLexical : 0,
      coverage: c.contentTerms ? (top.matchedTerms ?? 0) / c.contentTerms : 0,
    });
  }
  return rows;
}

type Veto = [string, (r: Row) => boolean];
const within = (rank: number | null, k: number) => rank !== null && rank <= k;
export const VETOES: Veto[] = [
  ...[1, 2, 3].map((k): Veto => [
    `vector and BM25 rank <= ${k}`,
    (r) => within(r.vectorRank, k) && within(r.lexicalRank, k),
  ]),
  ...[1, 3].map((k): Veto => [
    `BM25 rank <= ${k}, score >= 0.9 of best`,
    (r) => within(r.lexicalRank, k) && r.lexicalShare >= 0.9,
  ]),
  ...[0.6, 0.75, 1].map((c): Veto => [`content terms >= ${c}`, (r) => r.coverage >= c]),
  [
    'content terms >= 0.6, vector and BM25 rank 1',
    (r) => r.coverage >= 0.6 && r.vectorRank === 1 && r.lexicalRank === 1,
  ],
];

if (import.meta.main) {
  const pairs = Bun.argv.slice(2);
  if (!pairs.length) {
    process.stderr.write('Usage: see the header of abstention-veto-fit.ts\n');
    process.exit(1);
  }
  const rows: Row[] = [];
  for (const pair of pairs) {
    const [set, spec] = pair.split('=', 2) as [string, string];
    const [capturesPath, labelsPath] = spec.split('@') as [string, string];
    const captures: Capture[] = (await Bun.file(capturesPath).json()).captures;
    rows.push(...rowsOf(set, captures, await labels(labelsPath)));
  }
  const show = (list: Row[]) => list.map((r) => `${r.set}:${r.id}`).join(', ') || 'none';
  console.log(`Abstained above the cutoff: answerable ${show(rows.filter((r) => r.answerable))}`);
  const scopes: [string, QuestionKind[]][] = [
    ['all kinds', ['specific', 'open', 'permission']],
    ['open and permission', ['open', 'permission']],
    ['open', ['open']],
  ];
  for (const [label, test] of VETOES)
    for (const [scope, kinds] of scopes) {
      const kept = rows.filter((r) => kinds.includes(r.kind) && test(r));
      const gained = kept.filter((r) => r.answerable);
      const leaked = kept.filter((r) => !r.answerable);
      console.log(
        `- ${label} (${scope}): answers ${show(gained)}; leaks ${leaked.length}: ${show(leaked)}`,
      );
    }
  console.log(
    `Rule: ${JSON.stringify(ABSTENTION)}; cutoff ${MINIMUM_SCORE}. A veto ships only if it answers something and leaks nothing on g or a private set.`,
  );
}
