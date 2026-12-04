import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { prepare } from '@/src/prepare';
import {
  abstains,
  ABSTENTION,
  confidence,
  MINIMUM_SCORE,
  search,
  type Abstention,
} from '@/src/search';
import { AppError } from '@/src/errors';
import { readSnapshot } from '@/src/store';
import { cleanup, repository } from '@/test/helpers';

afterEach(cleanup);
test('reranking uses original question and complete candidates, returning exact snapshot excerpts or empty', async () => {
  const root = repository();
  const directory = join(root, '.agent/knowledge');
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  const text =
    '# First\n' +
    'ordinary '.repeat(70) +
    'needle at the suffix.\n\n# Second\nComplementary needle detail.\n\n# Irrelevant\nOther content.';
  await Bun.write(join(directory, 'notes.md'), text);
  const config = { project: 'fixture', embedding: { model: 'openai/text-embedding-3-small' } };
  const embedding = async (inputs: string[]) => inputs.map(() => [1, 0]);
  await prepare(root, config, embedding, () => 'fixture');
  const snapshot = readSnapshot(root, config);
  rmSync(directory, { recursive: true });
  const options = {
    expansion: async () => ({ lex: ['detail'], vec: [], hyde: [] }),
    minimumScore: 0.5,
    reranking: async (query: string, documents: string[]) => {
      expect(query).toBe('needle');
      expect(documents).toHaveLength(snapshot.chunks.length);
      expect(documents.some((document) => document.includes('needle at the suffix.'))).toBe(true);
      return documents
        .map((document, index) => ({ index, score: document.includes('needle') ? 0.9 : 0.1 }))
        .sort((a, b) => b.score - a.score || a.index - b.index);
    },
  };
  const result = await search(root, config, 'needle', embedding, () => 'fixture', options);
  expect(result.results).toHaveLength(2);
  expect(result.found).toBe(true);
  expect(result).not.toHaveProperty('reason');
  expect(new Set(result.results.map((item) => item.source)).size).toBe(1);
  for (const item of result.results) {
    const { start, end } = item.snippetSpan;
    const exact = Array.from(text).slice(start, end).join('');
    expect(exact).toContain('needle');
    expect(item.snippet).toContain(exact);
    expect(end - start).toBeLessThanOrEqual(400);
  }
  const empty = await search(root, config, 'needle', embedding, () => 'fixture', {
    ...options,
    reranking: async (_query, documents) => documents.map((_, index) => ({ index, score: 0 })),
  });
  expect(empty.results).toEqual([]);
  expect(empty).toMatchObject({ found: false, reason: 'no_relevant_passages' });
  // A failed rerank degrades the search: fused results, unreranked and marked.
  const degraded = await search(root, config, 'needle', embedding, () => 'fixture', {
    ...options,
    reranking: async () => {
      throw new AppError('RATE_LIMITED', {
        stage: 'rerank',
        reason: 'rate_limit',
        retryAfterSeconds: 7,
      });
    },
  });
  expect(degraded).toMatchObject({
    found: true,
    confidence: 'unrated',
    judge: { status: 'not_run' },
    degraded: [
      {
        stage: 'rerank',
        effect: 'unreranked',
        code: 'RATE_LIMITED',
        retryable: true,
        retryAfterSeconds: 7,
      },
    ],
  });
  expect(degraded.results.length).toBeGreaterThan(0);
  expect(degraded.results[0]!.score).toBe(1);
  // A question the reranker cannot take still fails the search.
  const cause = new AppError('QUERY_TOO_LARGE');
  await expect(
    search(root, config, 'needle', embedding, () => 'fixture', {
      ...options,
      reranking: async () => {
        throw cause;
      },
    }),
  ).rejects.toBe(cause);
});

test('search abstains when the best rerank score barely lifts above the best cosine', async () => {
  const root = repository();
  const directory = join(root, '.agent/knowledge');
  mkdirSync(directory, { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  await Bun.write(join(directory, 'notes.md'), '# Topic\nNear miss.\n\n# Other\nUnrelated.');
  const config = { project: 'fixture', embedding: { model: 'openai/text-embedding-3-small' } };
  const embedding = async (inputs: string[]) => inputs.map(() => [1, 0]);
  await prepare(root, config, embedding, () => 'fixture');
  const ask = (score: number, abstention?: Abstention | null) =>
    search(root, config, 'near miss', embedding, () => 'fixture', {
      expansion: async () => ({ lex: [], vec: [], hyde: [] }),
      reranking: async (_query, documents) => documents.map((_, index) => ({ index, score })),
      ...(abstention === undefined ? {} : { abstention }),
    });
  // Every cosine is 1. Other embedding models are not calibrated: no abstention.
  expect(await ask(0.9)).toMatchObject({ found: true, confidence: 'unrated' });
  // Lift -0.1 and below the confident score: abstain.
  const abstained = await ask(0.8, ABSTENTION);
  expect(abstained.results).toEqual([]);
  expect(abstained).toMatchObject({ found: false, reason: 'no_relevant_passages' });
  // The per-passage cutoff still applies when abstention is off.
  expect((await ask(MINIMUM_SCORE - 0.01, null)).found).toBe(false);
  // A confident score answers even without lift.
  expect(await ask(ABSTENTION.confidentScore, ABSTENTION)).toMatchObject({
    found: true,
    confidence: 'high',
  });
  expect(abstains(0.8, 0.7, ABSTENTION)).toBe(false);
  expect(abstains(0.75, 0.7, ABSTENTION)).toBe(false);
  expect(abstains(0.72, 0.7, ABSTENTION)).toBe(true);
  expect(abstains(0.85, 0.84, ABSTENTION)).toBe(false);
  expect(abstains(0.1, 0.9, null)).toBe(false);
  // An open question needs only the open lift, which is below zero.
  expect(abstains(0.75, 0.81, ABSTENTION)).toBe(true);
  expect(abstains(0.75, 0.81, ABSTENTION, 'open')).toBe(false);
  expect(abstains(0.6, 0.7, ABSTENTION, 'open')).toBe(true);
  expect(abstains(0.1, 0.9, null, 'open')).toBe(false);
  // From the topic score up, open and permission questions need no lift.
  expect(abstains(0.72, 0.78, ABSTENTION, 'permission')).toBe(false);
  expect(abstains(0.69, 0.79, ABSTENTION, 'open')).toBe(false);
  expect(abstains(0.72, 0.78, ABSTENTION, 'specific')).toBe(true);
  expect(abstains(0.5, 0.53, ABSTENTION, 'permission')).toBe(true);
  // Exactly at the topic score no lift is needed; just below, the lifts apply.
  expect(abstains(0.61, 0.8, ABSTENTION, 'permission')).toBe(false);
  expect(abstains(0.61, 0.8, ABSTENTION, 'open')).toBe(false);
  expect(abstains(0.6099, 0.66, ABSTENTION, 'permission')).toBe(true);
  expect(abstains(0.6099, 0.8, ABSTENTION, 'open')).toBe(true);
  expect(abstains(0.6099, 0.69, ABSTENTION, 'open')).toBe(false);
  expect(abstains(0.5, 0.53, ABSTENTION, 'open')).toBe(false);
  // Without a topic score, the lifts alone decide.
  const { topicScore: _, ...withoutTopic } = ABSTENTION;
  expect(abstains(0.72, 0.78, withoutTopic, 'permission')).toBe(true);
  expect(abstains(0.69, 0.79, withoutTopic, 'open')).toBe(true);
  expect(confidence(0.8, 0.7, ABSTENTION)).toBe('high');
  expect(confidence(0.75, 0.7, ABSTENTION)).toBe('low');
  expect(confidence(0.85, 0.84, ABSTENTION)).toBe('high');
  expect(confidence(0.75, 0.7, null)).toBe('unrated');
});
