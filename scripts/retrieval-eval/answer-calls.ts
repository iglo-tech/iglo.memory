/**
 * Paid chat calls for the answer evaluation: a cost preflight, then the calls,
 * through the paid-call cache (IGLO_MEMORY_CACHE_DIR, as in the CLI).
 */
import { check, object } from '@/scripts/retrieval-eval/corpus';
import { currentPrices, type Prices } from '@/scripts/retrieval-eval/fresh-cost';
import { serializedChatTokens } from '@/scripts/retrieval-eval/token-budget';
import { requireCredential } from '@/src/credentials';
import { BASE_URL } from '@/src/embedding';
import { cacheDirectory, costSince, PaidCache, usd } from '@/src/paid-cache';
import { requestSearchJson } from '@/src/search-transport';

export type ChatPayload = { model: string; max_tokens: number } & Record<string, unknown>;
export type ChatJob = { id: string; payload: ChatPayload };
export type ChatPreflight = {
  calls: number;
  cachedCalls: number;
  /** An estimate: uncached prompt tokens, and every output priced at `max_tokens`. */
  estimatedUsd: number;
};
export type ChatRun<T> = {
  results: Map<string, T>;
  failures: { id: string; reason: string }[];
  preflight: ChatPreflight;
  /** Billed, from each response's `usage.cost`. */
  billed: { usd: number; paidCalls: number; cachedCalls: number; unknownCostRequests: number };
};
const URL = `${BASE_URL}/chat/completions`;
const CALL_MS = 120_000;
const CONCURRENCY = 6;

/** Runs `work` on every item, at most `CONCURRENCY` at a time, and keeps the order. */
export async function pooled<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  const queue = items.map((item, index) => ({ item, index }));
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift())
      results[next.index] = await work(next.item);
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
}

/** The text of a completed, unrefused answer by `model`; throws on any other response. */
export function chatText(body: unknown, model: string): string {
  const root = object(body);
  // The transport retries a 200 reply that carries an error; it must not be cached first.
  check(root.error === undefined || root.error === null, 'The provider returned an error');
  check(root.model === model, `Answered by ${String(root.model)}, not ${model}`);
  check(Array.isArray(root.choices) && root.choices.length === 1, 'Expected one choice');
  const choice = object(root.choices[0]);
  check(choice.finish_reason === 'stop', `Finish reason ${String(choice.finish_reason)}`);
  const message = object(choice.message);
  check(message.refusal === undefined || message.refusal === null, 'The model refused');
  check(typeof message.content === 'string' && message.content.trim(), 'Empty response');
  return message.content.trim();
}

/** Prices only the calls that the cache lacks. */
export function chatPreflight(jobs: ChatJob[], cache: PaidCache, prices: Prices): ChatPreflight {
  const uncached = jobs.filter((job) => cache.lookup(URL, job.payload) === undefined);
  const estimate = uncached.reduce((sum, { payload }) => {
    const price = prices.chat[payload.model];
    check(price, `No price for ${payload.model}`);
    return (
      sum + serializedChatTokens(payload) * price.prompt + payload.max_tokens * price.completion
    );
  }, 0);
  return {
    calls: jobs.length,
    cachedCalls: jobs.length - uncached.length,
    estimatedUsd: usd(estimate),
  };
}

/**
 * Runs every job, or none when the estimate is over `capUsd`. `parse` turns a
 * response body into a result and throws when it is not one; such a response
 * is a failure and is not cached, so a rerun asks again.
 */
export async function runChats<T>(
  jobs: ChatJob[],
  parse: (body: unknown, payload: Record<string, unknown>) => T,
  options: {
    capUsd: number;
    request?: typeof fetch;
    key?: () => string;
    directory?: string | null;
    prices?: Prices;
  },
): Promise<ChatRun<T>> {
  const cache = new PaidCache(
    options.directory === undefined ? cacheDirectory() : options.directory,
    (value, body) => {
      try {
        parse(value, body);
        return true;
      } catch {
        return false;
      }
    },
  );
  const uncached = jobs.filter((job) => cache.lookup(URL, job.payload) === undefined);
  const models = [...new Set(uncached.map((job) => job.payload.model))];
  const prices =
    options.prices ?? (await currentPrices({ embedding: [], chat: models, rerank: [] }));
  const preflight = chatPreflight(jobs, cache, prices);
  console.error(`Preflight (estimate): ${JSON.stringify(preflight)}`);
  check(
    preflight.estimatedUsd <= options.capUsd,
    `Estimated $${preflight.estimatedUsd} is over the $${options.capUsd} cap; nothing was sent`,
  );
  const mark = cache.mark();
  const request = cache.fetch(options.request ?? fetch);
  const key = preflight.cachedCalls < jobs.length ? (options.key ?? requireCredential)() : '';
  const results = new Map<string, T>();
  const failures: { id: string; reason: string }[] = [];
  await pooled(jobs, async (job) => {
    try {
      const body = await requestSearchJson(
        URL,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(job.payload),
        },
        {
          deadline: performance.now() + CALL_MS,
          attemptLimit: CALL_MS,
          maxBytes: 64 * 1024,
          code: 'JUDGE_FAILED',
          model: job.payload.model,
        },
        request,
      );
      results.set(job.id, parse(body, job.payload));
    } catch (error) {
      failures.push({ id: job.id, reason: error instanceof Error ? error.message : 'Failed' });
    }
  });
  const cost = costSince(cache, mark);
  const billed = {
    usd: cost.spentUsd,
    paidCalls: cost.calls.judge.paid,
    cachedCalls: cost.calls.judge.cached,
    unknownCostRequests: cost.unknownCostRequests,
  };
  console.error(`Billed: ${JSON.stringify(billed)}`);
  return { results, failures, preflight, billed };
}
