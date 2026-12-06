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
/** Earlier IDs of DEFAULT_RERANK_MODEL, read as DEFAULT_RERANK_MODEL. */
export const LEGACY_RERANK_MODELS: readonly string[] = ['voyageai/rerank-2.5'];
/** The folders indexed when `.agent/memory.json` names no `sources`. */
export const DEFAULT_SOURCES: readonly string[] = ['.agent/knowledge', '.agent/decisions'];
export type Config = {
  project: string;
  embedding: { model: string };
  /**
   * `retrieval.model` and `judge.model` replace the pinned rerank and judge
   * models, a way out when OpenRouter renames or retires one before a release
   * follows. Search then reports `confidence: "unrated"` for what the
   * replaced model decided (docs/model-replacement.md, "Override in the configuration").
   */
  retrieval?: { model: string };
  judge?: { model: string };
  /**
   * Repository-relative folders to index (`validSources`); default
   * DEFAULT_SOURCES. Read through `sourcesOf`.
   */
  sources?: string[];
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

/**
 * Folders that `sources` may not name or lie in, compared without case (macOS
 * folders are case-insensitive): the vector store, the drafts folder that is
 * never indexed, and Git's own folder. Naming one is a mistake to report.
 */
const RESERVED_SOURCES = ['.agent/memory-vectors', '.agent/memory-index', '.agent/inbox', '.git'];
/** An OpenRouter model ID, `vendor/model`, as the rerank request accepts it (src/rerank.ts). */
const MODEL_ID = /^[\w.-]+\/[\w.:-]+$/;
/**
 * A valid `sources`: a non-empty array of distinct repository-relative folder
 * paths, `/` separated, each segment non-empty and neither `.` nor `..`, no
 * leading or trailing `/`, no backslash, none inside another (without case),
 * and none at or inside a reserved folder (RESERVED_SOURCES).
 */
export function validSources(value: unknown): value is string[] {
  if (!Array.isArray(value) || !value.length) return false;
  const inside = (path: string, folder: string) => path === folder || path.startsWith(folder + '/');
  for (const path of value) {
    if (!validText(path) || path !== path.trim() || path.includes('\\')) return false;
    const segments = path.split('/');
    if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return false;
    const folded = path.toLowerCase();
    if (RESERVED_SOURCES.some((folder) => inside(folded, folder) || inside(folder, folded)))
      return false;
  }
  // Without case too: on a case-insensitive disk `Docs` and `docs/api` overlap.
  const folded = value.map((path) => path.toLowerCase());
  return folded.every((path, index) =>
    folded.every((other, at) => at === index || !inside(path, other)),
  );
}
/** The folders `config` indexes. */
export const sourcesOf = (config: Pick<Config, 'sources'>): readonly string[] =>
  config.sources ?? DEFAULT_SOURCES;
/** The rerank model search uses: the pinned one unless `retrieval.model` replaces it. */
export const rerankModel = (config: Pick<Config, 'retrieval'>): string =>
  config.retrieval?.model ?? DEFAULT_RERANK_MODEL;
/** The judge model search uses: the pinned one unless `judge.model` replaces it. */
export const judgeModel = (config: Pick<Config, 'judge'>): string =>
  config.judge?.model ?? JUDGE_MODEL;

export function validateConfig(value: unknown): Config {
  if (
    !record(value) ||
    !validText(value.project) ||
    !record(value.embedding) ||
    !validText(value.embedding.model)
  ) {
    throw new AppError('CONFIG_INVALID');
  }
  // A model override is one exact OpenRouter model ID (`vendor/model`), so a
  // malformed one fails here, not on every search.
  for (const section of [value.retrieval, value.judge])
    if (
      section !== undefined &&
      (!record(section) || !validText(section.model) || !MODEL_ID.test(section.model))
    )
      throw new AppError('CONFIG_INVALID');
  if (value.sources !== undefined && !validSources(value.sources))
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
    ...(record(value.retrieval) && typeof value.retrieval.model === 'string'
      ? {
          retrieval: {
            model: LEGACY_RERANK_MODELS.includes(value.retrieval.model)
              ? DEFAULT_RERANK_MODEL
              : value.retrieval.model,
          },
        }
      : {}),
    ...(record(value.judge) && typeof value.judge.model === 'string'
      ? { judge: { model: value.judge.model } }
      : {}),
    ...(value.sources !== undefined ? { sources: [...(value.sources as string[])] } : {}),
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
