import { Tokenizer } from '@huggingface/tokenizers';
import { Tiktoken } from 'js-tiktoken/lite';
import cl100k from 'js-tiktoken/ranks/cl100k_base';
// A text import keeps the 5 MB vocabulary out of startup: evaluating it as a JSON
// module took about 350 ms in the compiled CLI, even for `--version`. It is parsed
// only when a text is too long for the byte bound below to prove it fits.
import tokenizerText from '@/assets/tokenizers/qwen3-embedding/tokenizer.json' with { type: 'text' };
import tokenizerConfig from '@/assets/tokenizers/qwen3-embedding/tokenizer_config.json';
import { AppError } from '@/src/errors';

export const QWEN_MODEL = 'qwen/qwen3-embedding-8b';
export const DOCUMENT_FORMAT = 'context-json-v2';
const revision = '1d8ad4ca9b3dd8059ad90a75d4983776a23d44af';
let qwen: Tokenizer | undefined;
let voyage: Tokenizer | undefined;
let openai: Tiktoken | undefined;
let tokenizerData: Record<string, unknown> | undefined;
const tokenizerJSON = () =>
  (tokenizerData ??= JSON.parse(tokenizerText as unknown as string) as Record<string, unknown>);
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
/**
 * Context prefixes by model and fields. A prefix depends only on them, and a
 * passage's list items share its prefix, so loading a snapshot counts the
 * tokens of each long prefix once instead of once per passage and item.
 */
const contexts = new Map<string, string>();
const format = (fields: string[]) => `Context: ${JSON.stringify(fields)}\n\n`;
const CONTEXT_CACHE_LIMIT = 100_000;
function valid(text: string) {
  if (!text.isWellFormed()) throw new AppError('SOURCE_INVALID');
}
/**
 * Upper bound on the token count of every counter here, without loading a tokenizer.
 * Byte-level BPE starts from one symbol per byte of the normalized text and merges
 * only shrink that; added tokens are whole strings, so they shrink it too. The Qwen
 * and Voyage tokenizers normalize with NFC (which can lengthen text, so the bound
 * measures the normalized form) and add at most one EOS token. cl100k does not
 * normalize, and the fallback counter is the UTF-8 byte length itself.
 */
export function tokenBound(text: string): number {
  valid(text);
  return Math.max(bytes(text), bytes(text.normalize('NFC'))) + 1;
}
/** Whether `text` has at most `limit` tokens; counts exactly only when the bound is too high. */
export function withinTokens(text: string, limit: number, count: (text: string) => number) {
  return tokenBound(text) <= limit || count(text) <= limit;
}
export function voyageTokens(text: string): number {
  valid(text);
  voyage ??= new Tokenizer(
    {
      ...tokenizerJSON(),
      post_processor: {
        type: 'ByteLevel',
        add_prefix_space: false,
        trim_offsets: false,
        use_regex: false,
      },
    },
    tokenizerConfig,
  );
  return voyage.encode(text, { add_special_tokens: true }).ids.length;
}
export function budgetFor(model: string = QWEN_MODEL) {
  const isQwen = model === QWEN_MODEL;
  const isOpenAI = ['openai/text-embedding-3-small', 'openai/text-embedding-3-large'].includes(
    model,
  );
  const known = isQwen || isOpenAI;
  const count = (text: string): number => {
    valid(text);
    if (isQwen) {
      qwen ??= new Tokenizer(tokenizerJSON(), tokenizerConfig);
      return qwen.encode(text, { add_special_tokens: true }).ids.length;
    }
    if (isOpenAI) {
      openai ??= new Tiktoken(cl100k);
      return openai.encode(text, [], []).length;
    }
    return bytes(text);
  };
  const limit = known ? 8192 : 2048;
  /**
   * The context prefix prepare gives a passage: the complete form when it fits
   * 256 tokens, else a digest form. Memoized per model and fields, since every
   * passage and item under the same headings needs the same one.
   */
  const context = (project: string, source: string, headings: string[]): string => {
    const full = [project, source, ...headings];
    full.forEach(valid);
    const key = model + '\0' + JSON.stringify(full);
    const cached = contexts.get(key);
    if (cached !== undefined) return cached;
    if (contexts.size >= CONTEXT_CACHE_LIMIT) contexts.clear();
    const prefix = derive(full);
    contexts.set(key, prefix);
    return prefix;
  };
  /** The complete form of the prefix, whether or not it fits 256 tokens. */
  const completeContext = (project: string, source: string, headings: string[]): string => {
    const full = [project, source, ...headings];
    full.forEach(valid);
    return format(full);
  };
  const derive = (full: string[]): string => {
    const [project, source, ...headings] = full as [string, string, ...string[]];
    const complete = format(full);
    // The byte bound proves short metadata fits without tokenizer work per passage.
    if (tokenBound(complete) <= 256) return complete;
    if (complete.length <= 4096 && count(complete) <= 256) return complete;
    const digest = new Bun.CryptoHasher('sha256').update(JSON.stringify(full)).digest('hex');
    const previews = [project, source, headings.at(-1) ?? ''].map((value, index) => {
      const chars = Array.from(value);
      if (chars.length <= 1024) return value;
      return index === 1 ? '…' + chars.slice(-1024).join('') : chars.slice(0, 1024).join('') + '…';
    });
    for (;;) {
      const prefix = format([`context-sha256:${digest}`, ...previews]);
      if (count(prefix) <= 256) return prefix;
      const lengths = previews.map((value) => Array.from(value).length);
      const longest = Math.max(...lengths);
      if (!longest) throw new AppError('SOURCE_INVALID');
      const index = lengths.indexOf(longest);
      const chars = Array.from(previews[index]!);
      previews[index] =
        index === 1
          ? chars.slice(Math.ceil(chars.length / 2)).join('')
          : chars.slice(0, Math.floor(chars.length / 2)).join('');
    }
  };
  return {
    count,
    /** Most tokens one embedding input may hold. */
    limit,
    context,
    completeContext,
    tokenizerVersion: isQwen
      ? `qwen3-${revision}-eos-v1`
      : isOpenAI
        ? 'cl100k-base-js-tiktoken-1.0.21'
        : 'utf8-byte-budget-v1',
    queryFormatVersion: isQwen ? 'qwen-documentation-query-v1' : 'plain-query-v1',
    formatQuery(question: string): string {
      if (!question.isWellFormed() || !question.trim()) throw new AppError('QUERY_TOO_LARGE');
      const input = isQwen
        ? 'Instruct: Given a question about project documentation, retrieve relevant passages that answer the question\nQuery: ' +
          question
        : question;
      if (
        !withinTokens(input, limit, count) ||
        !withinTokens(question, 2048, voyageTokens) ||
        bytes(JSON.stringify(question)) > 16384
      )
        throw new AppError('QUERY_TOO_LARGE');
      return input;
    },
    fitsDocument(prefix: string, body: string): boolean {
      const input = prefix + body;
      valid(input);
      // Exact counts never exceed tokenBound, so short inputs skip the tokenizers.
      return (
        withinTokens(input, limit, count) &&
        bytes(JSON.stringify(input)) <= 32768 &&
        withinTokens(input, 4096, voyageTokens)
      );
    },
    batches(inputs: string[]): string[][] {
      const maxItems = isQwen ? 32 : isOpenAI ? 64 : 1;
      const maxTokens = isQwen ? 32768 : isOpenAI ? 300000 : 2048;
      // Exact counts never exceed the bounds, so when the bounds fit in one batch
      // exact counting would build the same single batch.
      if (inputs.length && inputs.length <= maxItems) {
        let total = 0;
        for (const input of inputs) {
          if (!input.isWellFormed() || !input.length)
            throw new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'budget' });
          const bound = tokenBound(input);
          if (bound > limit) {
            total = Infinity;
            break;
          }
          total += bound;
        }
        if (total <= maxTokens) return [[...inputs]];
      }
      const batches: string[][] = [];
      let batch: string[] = [],
        total = 0;
      for (const input of inputs) {
        if (!input.isWellFormed() || !input.length)
          throw new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'budget' });
        const tokens = count(input);
        if (tokens > limit)
          throw new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'budget' });
        if (batch.length && (batch.length >= maxItems || total + tokens > maxTokens)) {
          batches.push(batch);
          batch = [];
          total = 0;
        }
        batch.push(input);
        total += tokens;
      }
      if (batch.length) batches.push(batch);
      return batches;
    },
  };
}
