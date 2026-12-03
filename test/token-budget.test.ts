import { expect, test } from 'bun:test';
import { budgetFor, tokenBound, voyageTokens, withinTokens } from '@/src/token-budget';

test('pinned Qwen EOS and derived Voyage counts preserve literal inputs', () => {
  const budget = budgetFor();
  expect(voyageTokens('Zażółć gęślą jaźń')).toBe(11);
  for (const text of [
    'Hello World',
    'Zażółć gęślą jaźń',
    'é e\u0301 漢字 😀',
    '<|endoftext|>',
    '```ts\nBun.spawn([]);\n```',
  ]) {
    expect(budget.count(text)).toBe(voyageTokens(text) + 1);
  }
  expect(() => budget.count('\ud800')).toThrow();
});

test('complete input limits and batch caps never clip or omit inputs', () => {
  const budget = budgetFor();
  const input = ' a'.repeat(8191);
  expect(budget.count(input)).toBe(8192);
  expect(budget.batches(Array(5).fill(input)).map((batch) => batch.length)).toEqual([4, 1]);
  expect(() => budget.batches([input + ' a'])).toThrow();
  expect(budget.batches(Array(33).fill('hello')).map((batch) => batch.length)).toEqual([32, 1]);
  expect(budget.batches([])).toEqual([]);
  expect(() => budget.batches([''])).toThrow();
  expect(budgetFor('custom/model').batches(['one', 'two'])).toEqual([['one'], ['two']]);
  expect(budgetFor('custom/model').count('😀')).toBe(4);
});

test('bounded context, original query and complete Voyage document envelope', () => {
  const budget = budgetFor();
  const prefix = budget.context('project'.repeat(2000), 'path/'.repeat(2000) + 'file.md', [
    'heading'.repeat(2000),
  ]);
  expect(budget.count(prefix)).toBeLessThanOrEqual(256);
  expect(prefix).toContain('context-sha256:');
  expect(prefix).toContain('file.md');
  expect(prefix).toBe(
    budget.context('project'.repeat(2000), 'path/'.repeat(2000) + 'file.md', [
      'heading'.repeat(2000),
    ]),
  );
  const question = '  Kto ma dostęp do użytkownika? e\u0301';
  expect(budget.formatQuery(question)).toEndWith('Query: ' + question);
  expect(() => budget.formatQuery(' a'.repeat(2049))).toThrow();
  expect(budget.fitsDocument('', ' a'.repeat(4096))).toBe(true);
  expect(budget.fitsDocument('', ' a'.repeat(4097))).toBe(false);
  expect(budgetFor('openai/text-embedding-3-small').count('<|endoftext|>')).toBeGreaterThan(1);
});

test('known OpenAI models retain the verified 64-input batch contract', () => {
  expect(
    budgetFor('openai/text-embedding-3-small')
      .batches(Array(65).fill('hello'))
      .map((batch) => batch.length),
  ).toEqual([64, 1]);
});

test('the byte bound is never below an exact count, so it can skip loading a tokenizer', () => {
  const qwen = budgetFor();
  const openai = budgetFor('openai/text-embedding-3-small');
  const custom = budgetFor('custom/model');
  const samples = [
    'a',
    'Hello World',
    'Zażółć gęślą jaźń',
    'é e\u0301 漢字 😀',
    // NFC lengthens these: U+0344 and U+FB2C decompose and do not recompose.
    '\u0344\u0344\u0344',
    '\ufb2c'.repeat(5),
    '<|endoftext|><|im_start|>',
    '```ts\nBun.spawn([]);\n```',
    ' '.repeat(40) + '\n\n\t',
    '0123456789'.repeat(20),
  ];
  for (const text of samples) {
    expect(tokenBound(text)).toBeGreaterThanOrEqual(qwen.count(text));
    expect(tokenBound(text)).toBeGreaterThanOrEqual(voyageTokens(text));
    expect(tokenBound(text)).toBeGreaterThanOrEqual(openai.count(text));
    expect(tokenBound(text)).toBeGreaterThanOrEqual(custom.count(text));
  }
  expect(() => tokenBound('\ud800')).toThrow();
  // Over the bound, the exact counter decides.
  const long = ' a'.repeat(8191);
  expect(tokenBound(long)).toBeGreaterThan(8192);
  expect(withinTokens(long, 8192, qwen.count)).toBe(true);
  expect(withinTokens(long + ' a', 8192, qwen.count)).toBe(false);
});

test('batches from bounds match batches from exact counts', () => {
  const qwen = budgetFor();
  const inputs = ['short', 'Zażółć gęślą jaźń', '\u0344'.repeat(3)];
  expect(qwen.batches(inputs)).toEqual([inputs]);
  expect(() => qwen.batches(['ok', ''])).toThrow();
  expect(() => qwen.batches(['ok', '\ud800'])).toThrow();
  const near = ' a'.repeat(4000);
  expect(qwen.batches([near, near, near]).map((batch) => batch.length)).toEqual([3]);
});
