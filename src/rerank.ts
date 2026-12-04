import { DEFAULT_RERANK_MODEL } from '@/src/config';
import { BASE_URL } from '@/src/embedding';
import { AppError } from '@/src/errors';
import { record } from '@/src/files';
import { requestSearchJson } from '@/src/search-transport';
import { tokenBound, voyageTokens, withinTokens } from '@/src/token-budget';

const MAX_BYTES = 2 * 1024 * 1024;
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const failure = (reason: 'provider' | 'budget' | 'invalid_response' = 'invalid_response') =>
  new AppError('RERANK_FAILED', { stage: 'rerank', reason });
/**
 * The product reranks only with DEFAULT_RERANK_MODEL. An evaluation variant
 * (`variant: true`) may name another provider model ID.
 */
function supported(model: string, variant = false) {
  if (variant ? !/^[\w.-]+\/[\w.:-]+$/.test(model) : model !== DEFAULT_RERANK_MODEL)
    throw failure('provider');
}

function fitsBudget(query: string, documents: string[], count: (text: string) => number) {
  const queryTokens = count(query);
  let total = queryTokens * documents.length;
  for (const document of documents) {
    const tokens = count(document);
    if (tokens > 4096 || tokens + queryTokens > 6144) return false;
    total += tokens;
  }
  return total <= 245760;
}

export function rerankRequest(
  query: string,
  documents: string[],
  model: string = DEFAULT_RERANK_MODEL,
  variant = false,
) {
  supported(model, variant);
  if (!query.isWellFormed() || !query.trim() || bytes(JSON.stringify(query)) > 16384)
    throw new AppError('QUERY_TOO_LARGE');
  if (!withinTokens(query, 2048, voyageTokens)) throw new AppError('QUERY_TOO_LARGE');
  if (!documents.length || documents.length > 40) throw failure('budget');
  for (const document of documents)
    if (!document.isWellFormed() || !document.length || bytes(JSON.stringify(document)) > 32768)
      throw failure('budget');
  // Exact counts never exceed tokenBound, so budgets that hold for the bounds hold
  // exactly; only otherwise is the tokenizer loaded to decide.
  if (!fitsBudget(query, documents, tokenBound) && !fitsBudget(query, documents, voyageTokens))
    throw failure('budget');
  const payload = { model, query, documents, top_n: documents.length };
  if (bytes(JSON.stringify(payload)) > MAX_BYTES) throw failure('budget');
  return payload;
}

/**
 * The product's reranker must answer as itself, with or without its vendor
 * prefix. A variant may answer under the provider's own name (Cohere answers
 * `rerank-v5.0-fast` for `cohere/rerank-5-fast`).
 */
function respondedBy(answered: unknown, model: string, variant: boolean) {
  if (variant) return typeof answered === 'string' && answered.length > 0;
  return answered === model || answered === model.slice(model.indexOf('/') + 1);
}

export function parseRerank(
  body: unknown,
  documents: string[],
  model: string = DEFAULT_RERANK_MODEL,
  variant = false,
): { index: number; score: number }[] {
  supported(model, variant);
  if (
    !documents.length ||
    documents.length > 40 ||
    !record(body) ||
    Object.hasOwn(body, 'error') ||
    !respondedBy(body.model, model, variant) ||
    !Array.isArray(body.results) ||
    body.results.length !== documents.length
  )
    throw failure();
  const seen = new Set<number>();
  const scores: { index: number; score: number }[] = [];
  for (const entry of body.results) {
    const result: unknown = entry;
    if (
      !record(result) ||
      typeof result.index !== 'number' ||
      !Number.isSafeInteger(result.index) ||
      result.index < 0 ||
      result.index >= documents.length ||
      seen.has(result.index) ||
      typeof result.relevance_score !== 'number' ||
      !Number.isFinite(result.relevance_score) ||
      !record(result.document) ||
      result.document.text !== documents[result.index]
    )
      throw failure();
    seen.add(result.index);
    scores.push({ index: result.index, score: result.relevance_score });
  }
  if (body.usage !== undefined) {
    if (!record(body.usage)) throw failure();
    for (const key of ['total_tokens', 'search_units']) {
      const value = body.usage[key];
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      )
        throw failure();
    }
    const cost = body.usage.cost;
    if (cost !== undefined && (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0))
      throw failure();
  }
  return scores.sort((a, b) => b.score - a.score || a.index - b.index);
}

export async function rerank(
  query: string,
  documents: string[],
  model: string,
  key: string,
  options: { deadline: number; variant?: boolean },
  request: typeof fetch = fetch,
): Promise<{ index: number; score: number }[]> {
  const { variant, ...transport } = options;
  try {
    if (performance.now() >= options.deadline) throw new AppError('SEARCH_TIMEOUT');
    const payload = rerankRequest(query, documents, model, variant);
    const body = await requestSearchJson(
      `${BASE_URL}/rerank`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      { ...transport, maxBytes: MAX_BYTES, code: 'RERANK_FAILED', model },
      request,
    );
    const result = parseRerank(body, documents, model, variant);
    if (performance.now() >= options.deadline) throw new AppError('SEARCH_TIMEOUT');
    return result;
  } catch (error) {
    if (performance.now() >= options.deadline) throw new AppError('SEARCH_TIMEOUT');
    throw error;
  }
}
