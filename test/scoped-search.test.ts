import { afterEach, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { prepare } from '@/src/prepare';
import { ABSTENTION, search } from '@/src/search';
import { AppError, describeError } from '@/src/errors';
import type { JudgePassage } from '@/src/judge';
import { cleanup, repository } from '@/test/helpers';

afterEach(cleanup);
const config = { project: 'fixture', embedding: { model: 'openai/text-embedding-3-small' } };
const credential = () => 'fixture';
const queryEmbedding = async (inputs: string[]) => inputs.map(() => [1, 0]);

/** A prepared repository; `vector` gives each embedded passage's vector from its input. */
async function corpus(files: Record<string, string>, vector: (input: string) => number[]) {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
  await prepare(root, config, async (inputs: string[]) => inputs.map(vector), credential);
  return root;
}
/** A reranker that scores each document by `score` and records what it was sent. */
function reranker(score: (document: string) => number) {
  const seen: string[][] = [];
  const reranking = async (_query: string, documents: string[]) => {
    seen.push(documents);
    return documents
      .map((document, index) => ({ index, score: score(document) }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
  };
  return { reranking, seen };
}
/** A judge that answers with `answering` and records the passages it read. */
function judgeStub(answering: number[] = []) {
  const seen: JudgePassage[][] = [];
  const judging = async (_query: string, passages: readonly JudgePassage[]) => {
    seen.push([...passages]);
    return { answering, unquoted: 0 };
  };
  return { judging, seen };
}
// Every passage has cosine 0.5 to the query, so a rerank score of 0.5 has no lift.
const halfCosine = () => [0.5, Math.sqrt(0.75)];

test('a scope fills the candidate lists from its own files: no under-fill', async () => {
  // 60 knowledge notes outrank the 3 decisions in both lists, so the unscoped
  // top 40 holds no decision: filtering after candidate selection would return nothing.
  const files: Record<string, string> = {};
  for (let i = 0; i < 60; i++)
    files[`.agent/knowledge/k${i}.md`] = `# Retention ${i}\nRetention policy, retention note ${i}.`;
  for (let i = 0; i < 3; i++)
    files[`.agent/decisions/d${i}.md`] = `# Decision ${i}\nWe chose a window of ${i + 7} days.`;
  const root = await corpus(files, (input) =>
    input.includes('Decision') ? [0.2, Math.sqrt(0.96)] : [0.99, Math.sqrt(1 - 0.99 ** 2)],
  );
  const options = { expansion: null, abstention: null, judging: null };
  const unscoped = reranker(() => 0.9);
  await search(root, config, 'retention', queryEmbedding, credential, {
    ...options,
    reranking: unscoped.reranking,
  });
  expect(unscoped.seen[0]).toHaveLength(40);
  expect(unscoped.seen[0]!.some((document) => document.includes('Decision'))).toBe(false);
  const scoped = reranker(() => 0.9);
  const result = await search(root, config, 'retention', queryEmbedding, credential, {
    ...options,
    reranking: scoped.reranking,
    paths: ['.agent/decisions'],
  });
  expect(scoped.seen[0]).toHaveLength(3);
  expect(scoped.seen[0]!.every((document) => document.includes('Decision'))).toBe(true);
  expect(result).toMatchObject({ found: true, paths: ['.agent/decisions'] });
  expect(result.results.map((item) => item.source).sort()).toEqual([
    '.agent/decisions/d0.md',
    '.agent/decisions/d1.md',
    '.agent/decisions/d2.md',
  ]);
});

const answerFiles = {
  '.agent/knowledge/retention.md': '# Retention\nLogs are kept for 30 days.',
  '.agent/knowledge/deploy.md': '# Deploy\nDeploys run from CI.',
  '.agent/decisions/database.md': '# Database\nWe chose Postgres for the main store.',
  '.agent/decisions/queue.md': '# Queue\nWe chose SQS for background jobs.',
};

test('a scoped search answers from a folder that holds the answer and abstains in one that lacks it', async () => {
  const root = await corpus(answerFiles, halfCosine);
  const score = (document: string) => (document.includes('30 days') ? 0.9 : 0.2);
  const options = { expansion: null, abstention: ABSTENTION };
  const run = (paths?: string[]) => {
    const stage = reranker(score);
    const judge = judgeStub([0]);
    const result = search(root, config, 'how long are logs kept', queryEmbedding, credential, {
      ...options,
      reranking: stage.reranking,
      judging: judge.judging,
      paths,
    });
    return { result, stage, judge };
  };
  const unscoped = await run().result;
  expect(unscoped).toMatchObject({ found: true, confidence: 'high' });
  expect(unscoped.results[0]!.source).toBe('.agent/knowledge/retention.md');
  expect(JSON.stringify(unscoped)).not.toContain('"paths"');
  const hit = await run(['.agent/knowledge']).result;
  expect(hit).toMatchObject({ found: true, confidence: 'high', paths: ['.agent/knowledge'] });
  expect(hit.results.map((item) => item.source)).toEqual(['.agent/knowledge/retention.md']);
  // The decisions say nothing about it: the best in-scope passage is below the
  // judge's zone, so search abstains without asking.
  const miss = run(['.agent/decisions']);
  expect(await miss.result).toMatchObject({
    found: false,
    reason: 'no_relevant_passages',
    judge: { status: 'not_run' },
    paths: ['.agent/decisions'],
    results: [],
  });
  expect(miss.stage.seen[0]).toHaveLength(2);
  expect(miss.stage.seen[0]!.some((document) => document.includes('30 days'))).toBe(false);
  expect(miss.judge.seen).toEqual([]);
});

test('the judge reads only passages in scope', async () => {
  const root = await corpus(answerFiles, halfCosine);
  // A grey-zone score: no lift over the cosine, but inside the judge's zone.
  const stage = reranker((document) => (document.includes('Postgres') ? 0.5 : 0.45));
  const judge = judgeStub([0]);
  const result = await search(root, config, 'which database', queryEmbedding, credential, {
    expansion: null,
    abstention: ABSTENTION,
    reranking: stage.reranking,
    judging: judge.judging,
    paths: ['.agent/decisions'],
  });
  expect(judge.seen).toHaveLength(1);
  expect(judge.seen[0]!.map((passage) => passage.source)).toEqual([
    '.agent/decisions/database.md',
    '.agent/decisions/queue.md',
  ]);
  expect(result).toMatchObject({ found: true, confidence: 'low', judge: { status: 'answered' } });
  expect(result.results[0]!.source).toBe('.agent/decisions/database.md');
});

test('-n truncates the returned list only: same ranking, abstention and judged passages', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 10; i++)
    files[`.agent/decisions/d${i}.md`] = `# Decision ${i}\nThe retention rule number ${i}.`;
  const root = await corpus(files, halfCosine);
  // Grey zone again, with a distinct score per note; the judge quotes the third.
  const score = (document: string) => 0.5 - Number(/number (\d)/.exec(document)![1]) / 1000;
  const run = async (limit?: number) => {
    const stage = reranker(score);
    const judge = judgeStub([2]);
    const result = await search(root, config, 'retention rule', queryEmbedding, credential, {
      expansion: null,
      abstention: ABSTENTION,
      minimumScore: 0.49,
      reranking: stage.reranking,
      judging: judge.judging,
      limit,
    });
    return { result, stage, judge };
  };
  const full = await run();
  expect(full.result.results).toHaveLength(8);
  expect(full.result.results[0]!.source).toBe('.agent/decisions/d2.md');
  for (const limit of [1, 3, 8]) {
    const limited = await run(limit);
    const { results, cost: _cost, ...rest } = limited.result;
    const { results: fullResults, cost: _fullCost, ...fullRest } = full.result;
    expect(results).toEqual(fullResults.slice(0, limit));
    // `index.buildMs` is a time; everything else must match.
    expect({ ...rest, index: { ...rest.index, buildMs: 0 } }).toEqual({
      ...fullRest,
      index: { ...fullRest.index, buildMs: 0 },
    });
    expect(limited.stage.seen).toEqual(full.stage.seen);
    expect(limited.judge.seen).toEqual(full.judge.seen);
  }
  // A failed rerank returns the fused order, cut to the same count.
  const degraded = await search(root, config, 'retention rule', queryEmbedding, credential, {
    expansion: null,
    limit: 2,
    reranking: async () => {
      throw new AppError('PROVIDER_UNAVAILABLE', { stage: 'rerank', reason: 'http_5xx' });
    },
  });
  expect(degraded).toMatchObject({ found: true, confidence: 'unrated' });
  expect(degraded.results).toHaveLength(2);
});

test('a scope over every file searches exactly as no scope', async () => {
  const root = await corpus(answerFiles, halfCosine);
  const run = async (paths?: string[]) => {
    const stage = reranker((document) => (document.includes('Postgres') ? 0.9 : 0.5));
    const result = await search(root, config, 'which database', queryEmbedding, credential, {
      expansion: null,
      reranking: stage.reranking,
      judging: null,
      paths,
    });
    return { result, stage };
  };
  const unscoped = await run();
  const everything = await run(['.agent']);
  expect(everything.stage.seen).toEqual(unscoped.stage.seen);
  const { paths, ...rest } = everything.result as typeof everything.result & { paths?: string[] };
  expect(paths).toEqual(['.agent']);
  // `index.buildMs` is a time; everything else must match exactly.
  const untimed = (result: typeof rest) => ({ ...result, index: { ...result.index, buildMs: 0 } });
  expect(JSON.stringify(untimed(rest))).toBe(JSON.stringify(untimed(unscoped.result)));
});

test('a prefix matches whole path segments; one that matches no passage is PATH_NOT_FOUND', async () => {
  const root = await corpus(answerFiles, halfCosine);
  const run = async (paths: string[]) => {
    const stage = reranker(() => 0.9);
    try {
      const result = await search(root, config, 'which database', queryEmbedding, credential, {
        expansion: null,
        reranking: stage.reranking,
        judging: null,
        paths,
      });
      return { result, stage };
    } catch (error) {
      return { error, stage };
    }
  };
  const file = await run(['.agent/knowledge/retention.md']);
  expect(file.result!.results.map((item) => item.source)).toEqual([
    '.agent/knowledge/retention.md',
  ]);
  const several = await run(['.agent/knowledge/deploy.md', '.agent/decisions']);
  expect(new Set(several.result!.results.map((item) => item.source))).toEqual(
    new Set([
      '.agent/knowledge/deploy.md',
      '.agent/decisions/database.md',
      '.agent/decisions/queue.md',
    ]),
  );
  // Prefixes are compared with the stored paths, not the file system, so the
  // case check holds on a case-insensitive one too.
  for (const paths of [
    ['.agent/decision'],
    ['.agent/knowledge/retention'],
    ['notes'],
    ['.Agent'],
  ]) {
    const missing = await run(paths);
    expect(missing.error).toBeInstanceOf(AppError);
    expect((missing.error as AppError).code).toBe('PATH_NOT_FOUND');
    expect((missing.error as AppError).details).toEqual({ paths });
    expect(missing.stage.seen).toEqual([]);
  }
  // One typo beside a prefix that matches fails and names only the typo,
  // instead of quietly searching the other prefix alone.
  for (const [paths, unmatched] of [
    [['.agent/Decisions', '.agent/knowledge'], ['.agent/Decisions']],
    [
      ['.agent/knowledge', 'notes', '.agent/decisions', '.agent/x'],
      ['notes', '.agent/x'],
    ],
  ]) {
    const missing = await run(paths!);
    expect((missing.error as AppError).code).toBe('PATH_NOT_FOUND');
    expect((missing.error as AppError).details).toEqual({ paths: unmatched });
    expect(describeError(missing.error).paths).toEqual(unmatched!);
    expect(missing.stage.seen).toEqual([]);
  }
});
