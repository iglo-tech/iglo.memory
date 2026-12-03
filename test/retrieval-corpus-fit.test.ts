import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BASELINE_BATCH,
  BASELINE_INPUT_TOKENS,
  baselineFit,
  proposalFit,
} from '@/scripts/retrieval-eval/corpus-fit';
import { cleanup, fixture } from '@/test/helpers';

afterEach(cleanup);

// One token per character keeps the arithmetic visible.
const count = (text: string) => text.length;

test('baseline fit rejects any input over the 8,191-token limit', () => {
  const fits = baselineFit('p', ['a'.repeat(BASELINE_INPUT_TOKENS), 'b'], count);
  expect(fits.ok).toBe(true);
  expect(fits.maxInputTokens).toBe(BASELINE_INPUT_TOKENS);
  const over = baselineFit('p', ['Project: p\nFile: x.md\nSection: s\n' + 'a'.repeat(9000)], count);
  expect(over.ok).toBe(false);
  expect(over.oversized).toHaveLength(1);
  expect(over.oversized[0]!.input).toBe('Project: p | File: x.md | Section: s');
});

test('baseline fit sums tokens per 64-input request', () => {
  const inputs = Array.from({ length: BASELINE_BATCH + 1 }, () => 'a'.repeat(5000));
  const fit = baselineFit('p', inputs, count);
  expect(fit.maxRequestTokens).toBe(BASELINE_BATCH * 5000);
  expect(fit.ok).toBe(false);
  expect(baselineFit('p', inputs.slice(0, 60), count).ok).toBe(true);
});

test('baseline fit counts cl100k tokens by default', () => {
  const fit = baselineFit('p', ['word '.repeat(9000)]);
  expect(fit.maxInputTokens).toBeGreaterThan(BASELINE_INPUT_TOKENS);
  expect(fit.ok).toBe(false);
});

test('proposal fit runs the product chunker and batcher offline', () => {
  const root = fixture();
  mkdirSync(join(root, '.agent', 'knowledge'), { recursive: true });
  const list = Array.from({ length: 2000 }, (_, i) => `- item ${i} with a link`).join('\n');
  writeFileSync(join(root, '.agent', 'knowledge', 'long.md'), `# Long\n\n${list}\n`);
  writeFileSync(join(root, '.agent', 'knowledge', 'short.md'), '# Short\n\nOne paragraph.\n');
  const fit = proposalFit(root, 'p');
  expect(fit.ok).toBe(true);
  expect(fit.documents).toBe(2);
  expect(fit.inputs).toBeGreaterThan(2);
  expect(fit.maxInputTokens).toBeLessThanOrEqual(8192);
});
