import { AppError } from '@/src/errors';

/**
 * Highest per-token USD price OpenRouter listed for each embedding model on
 * 2026-12-03 (any endpoint may serve a request). Used only to estimate a
 * prepare before it spends; the bill itself is read from responses.
 */
export const EMBEDDING_TOKEN_USD: Record<string, number> = {
  'qwen/qwen3-embedding-8b': 4e-8,
  'openai/text-embedding-3-small': 2e-8,
  'openai/text-embedding-3-large': 1.3e-7,
};
/** For a model not listed above: higher than any listed embedding price. */
export const UNKNOWN_TOKEN_USD = 1e-6;
export const DEFAULT_PREPARE_CAP_USD = 1;

export const embeddingTokenPrice = (model: string) =>
  EMBEDDING_TOKEN_USD[model] ?? UNKNOWN_TOKEN_USD;

/** `IGLO_MEMORY_PREPARE_MAX_USD`: the most one prepare may be estimated to spend. */
export function prepareCap(env: Record<string, string | undefined> = process.env): number {
  const value = env.IGLO_MEMORY_PREPARE_MAX_USD;
  if (value === undefined || value === '') return DEFAULT_PREPARE_CAP_USD;
  const cap = /^\d+(\.\d+)?$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isFinite(cap) || cap < 0) throw new AppError('SETTING_INVALID');
  return cap;
}
