import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '@/src/errors';
import { record } from '@/src/files';
import { readRegularFile } from '@/src/repository';

// Provider models, pinned to exact OpenRouter model IDs (never a `-latest` or
// `~` alias). Replacing one is a one-line change here plus one cached
// evaluation run: see docs/model-replacement.md.
export const DEFAULT_MODEL = 'qwen/qwen3-embedding-8b';
/**
 * Query expansion (src/expansion.ts) is off: on every evaluated set it changed
 * no graded result, and it was a third of the bill and most of the latency
 * (docs/decisions.md, "Turn query expansion off"). The model and reasoning
 * effort below are the evaluated setting to turn it back on with.
 */
export const EXPANSION_ENABLED = false;
export const EXPANSION_MODEL = 'openai/gpt-6-luna';
export const EXPANSION_EFFORT = 'none';
/**
 * The answer judge (src/judge.ts) asks this model, with this reasoning effort,
 * whether the best passages answer a question that search would otherwise
 * abstain on (docs/decisions.md, "Ask a model when search would abstain").
 */
export const JUDGE_MODEL = 'openai/gpt-6-luna';
export const JUDGE_EFFORT = 'none';
/**
 * Voyage rerank-2.5 under its listed ID. `voyageai/rerank-2.5`, the ID used
 * until v0.1.5, is an unlisted legacy alias of it: same model, same scores.
 */
export const DEFAULT_RERANK_MODEL = 'mongodb/rerank-2.5';
/** Earlier IDs of DEFAULT_RERANK_MODEL that `retrieval.model` still accepts. */
export const LEGACY_RERANK_MODELS: readonly string[] = ['voyageai/rerank-2.5'];
export type Config = {
  project: string;
  embedding: { model: string };
  retrieval?: { model: string };
  /** `search.autoEmbedCapUsd`: see src/pricing.ts, `autoEmbedCap`. */
  search?: { autoEmbedCapUsd: number };
};

function validText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    value.trim().length > 0 &&
    !value.includes('\r') &&
    !value.includes('\n') &&
    !value.includes('\0')
  );
}

export function validateConfig(value: unknown): Config {
  if (
    !record(value) ||
    !validText(value.project) ||
    !record(value.embedding) ||
    !validText(value.embedding.model)
  ) {
    throw new AppError('CONFIG_INVALID');
  }
  // Only one reranker is supported (under its current or an earlier ID);
  // reject any other value before search reaches it.
  if (
    value.retrieval !== undefined &&
    (!record(value.retrieval) ||
      (value.retrieval.model !== DEFAULT_RERANK_MODEL &&
        !LEGACY_RERANK_MODELS.includes(value.retrieval.model as string)))
  )
    throw new AppError('CONFIG_INVALID');
  if (
    value.search !== undefined &&
    (!record(value.search) ||
      (value.search.autoEmbedCapUsd !== undefined &&
        !(
          typeof value.search.autoEmbedCapUsd === 'number' &&
          Number.isFinite(value.search.autoEmbedCapUsd) &&
          value.search.autoEmbedCapUsd >= 0
        )))
  )
    throw new AppError('CONFIG_INVALID');
  // Return only supported settings. Reading never rewrites the user-owned bytes.
  return {
    project: value.project,
    embedding: { model: value.embedding.model },
    ...(record(value.retrieval) ? { retrieval: { model: DEFAULT_RERANK_MODEL } } : {}),
    ...(record(value.search) && typeof value.search.autoEmbedCapUsd === 'number'
      ? { search: { autoEmbedCapUsd: value.search.autoEmbedCapUsd } }
      : {}),
  };
}

export function readConfig(root: string): Config {
  try {
    if (!lstatSync(join(root, '.agent')).isDirectory()) throw new AppError('CONFIG_INVALID');
    return validateConfig(JSON.parse(readRegularFile(join(root, '.agent', 'memory.json'))));
  } catch {
    throw new AppError('CONFIG_INVALID');
  }
}
