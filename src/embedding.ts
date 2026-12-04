import { AppError } from '@/src/errors';
import { record } from '@/src/files';
import {
  needsErrorBody,
  networkFailure,
  providerError,
  readErrorBody,
  statusFailure,
  transientStatus,
} from '@/src/provider-errors';
import { requestSearchJson } from '@/src/search-transport';
export const BASE_URL = 'https://openrouter.ai/api/v1';
/**
 * Search starts a second, identical embedding request after this delay while
 * the first is still pending. Qwen latency through OpenRouter has a long tail
 * that is mostly independent between requests; see docs/decisions.md ("Hedge
 * search query embeddings" and "Faster search: overlap, earlier hedge, packed
 * index"). The delay is about the median latency, and in a live A/B the backup
 * went out on about 4 of 5 searches (1.8 requests per search instead of 1.2),
 * about $0.0003 more per 1,000 searches.
 */
export const SEARCH_EMBEDDING_HEDGE_MS = 750;
export function validVector(value: unknown, dimensions?: number): number[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    (dimensions !== undefined && value.length !== dimensions) ||
    !value.every((v: unknown) => typeof v === 'number' && Number.isFinite(v))
  )
    throw new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'invalid_response' });
  const vector: number[] = value.map((v) => Math.fround(v));
  if (!vector.every(Number.isFinite) || !vector.some((v) => v !== 0))
    throw new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'invalid_response' });
  return vector;
}
export function retryDelay(header: string | null, attempt: number, now = Date.now()): number {
  let server = 0;
  if (header !== null) {
    if (/^\d+$/.test(header.trim())) server = Number(header) * 1000;
    else {
      const date = Date.parse(header);
      if (Number.isFinite(date)) server = Math.max(0, date - now);
    }
  }
  return Math.max(1000 * 2 ** attempt, server);
}
export async function embed(
  inputs: string[],
  model: string,
  key: string,
  dimensions?: number,
  request: typeof fetch = fetch,
  sleep?: (ms: number) => Promise<unknown>,
  options?: { deadline: number; signal?: AbortSignal; hedgeAfter?: number },
): Promise<number[][]> {
  if (options) {
    const body = await requestSearchJson(
      `${BASE_URL}/embeddings`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: inputs, encoding_format: 'float' }),
      },
      {
        hedgeAfter: SEARCH_EMBEDDING_HEDGE_MS,
        ...options,
        maxBytes: 512 * 1024,
        code: 'EMBEDDING_FAILED',
        model,
      },
      request,
      sleep,
    );
    try {
      const vectors = parseEmbeddings(body, inputs.length, dimensions);
      if (performance.now() >= options.deadline) throw new AppError('SEARCH_TIMEOUT');
      return vectors;
    } catch (error) {
      if (performance.now() >= options.deadline) throw new AppError('SEARCH_TIMEOUT');
      if (error instanceof AppError && error.code === 'SEARCH_TIMEOUT') throw error;
      throw new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'invalid_response' });
    }
  }
  const deadline = performance.now() + 120_000;
  // What the call fails with when every attempt failed transiently.
  let failure = new AppError('PROVIDER_TIMEOUT', { stage: 'embedding', reason: 'timeout' });
  for (let attempt = 0; attempt < 4; attempt++) {
    let body: unknown;
    let delay = 1000 * 2 ** attempt;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    try {
      const response = await request(`${BASE_URL}/embeddings`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(Math.ceil(Math.min(30_000, remaining))),
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: inputs, encoding_format: 'float' }),
      });
      if (transientStatus(response.status)) {
        const header = response.headers.get('Retry-After');
        failure = statusFailure(response.status, 'embedding', { retryAfter: header, model });
        delay = retryDelay(header, attempt);
        await response.body?.cancel();
      } else if (!response.ok) {
        const reply = needsErrorBody(response.status, true) && response.body ? response.body : null;
        if (!reply) await response.body?.cancel();
        throw statusFailure(response.status, 'embedding', {
          body: reply ? await readErrorBody(reply.getReader()) : undefined,
          model,
        });
      } else {
        try {
          body = await response.json();
        } catch (error) {
          if (
            error instanceof Error &&
            (error.name === 'TimeoutError' || error.name === 'AbortError')
          )
            throw error;
          throw new AppError('EMBEDDING_FAILED', {
            stage: 'embedding',
            reason: 'invalid_response',
          });
        }
        const carried = providerError(body)?.status;
        if (carried === undefined) return parseEmbeddings(body, inputs.length, dimensions);
        failure = statusFailure(carried, 'embedding', { body, model });
        if (!transientStatus(carried)) throw failure;
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      failure = networkFailure(error, 'embedding');
      if (failure.code === 'TLS_FAILED') throw failure;
    }
    if (attempt === 3 || delay >= deadline - performance.now()) break;
    await (sleep ? sleep(delay) : Bun.sleep(delay));
  }
  // A wait longer than the budget left still tells the caller how long to wait.
  throw failure;
}

function parseEmbeddings(body: unknown, count: number, dimensions?: number): number[][] {
  if (!record(body) || !Array.isArray(body.data) || body.data.length !== count)
    throw new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'invalid_response' });
  // oxlint-disable-next-line unicorn/no-new-array -- Populate slots by validated response index.
  const vectors: number[][] = new Array(count);
  let expected = dimensions;
  for (const item of body.data as unknown[]) {
    if (
      !record(item) ||
      !Number.isInteger(item.index) ||
      (item.index as number) < 0 ||
      (item.index as number) >= count ||
      vectors[item.index as number]
    )
      throw new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'invalid_response' });
    const vector = validVector(item.embedding, expected);
    expected ??= vector.length;
    vectors[item.index as number] = vector;
  }
  return vectors;
}
