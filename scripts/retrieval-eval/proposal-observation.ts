import { readConfig } from '@/src/config';
import { AppError } from '@/src/errors';
import { search } from '@/src/search';
import { requireCredential } from '@/src/credentials';
import { cacheDirectory, costSince, PaidCache } from '@/src/paid-cache';
import { EXPANSION_EFFORT, EXPANSION_MODEL } from '@/src/config';
import { expand } from '@/src/expansion';
import { rerank } from '@/src/rerank';

/**
 * An evaluation variant of the proposal: another expansion or rerank model,
 * or either stage off (`null`), and another reasoning effort for expansion.
 * Unset fields keep the product's own stage.
 */
export type ProposalVariant = {
  expansionModel?: string | null;
  expansionEffort?: string;
  rerankModel?: string | null;
};
export const VARIANT_ENV = {
  expansionModel: 'IGLO_EVAL_EXPANSION_MODEL',
  expansionEffort: 'IGLO_EVAL_EXPANSION_EFFORT',
  rerankModel: 'IGLO_EVAL_RERANK_MODEL',
} as const;
/** Reasoning efforts an expansion variant may send. */
export const EXPANSION_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'];

/** The variant as environment for the observer process; `off` turns a stage off. */
export const variantEnvironment = (variant: ProposalVariant = {}) =>
  Object.fromEntries(
    (Object.keys(VARIANT_ENV) as (keyof ProposalVariant)[])
      .filter((field) => variant[field] !== undefined)
      .map((field) => [VARIANT_ENV[field], variant[field] ?? 'off']),
  );

export function variantFromEnvironment(env: Record<string, string | undefined>): ProposalVariant {
  const read = (name: string) => {
    const value = env[name];
    return value === undefined || value === '' ? undefined : value === 'off' ? null : value;
  };
  return {
    expansionModel: read(VARIANT_ENV.expansionModel),
    expansionEffort: read(VARIANT_ENV.expansionEffort) ?? undefined,
    rerankModel: read(VARIANT_ENV.rerankModel),
  };
}

/** Search options that apply a variant through search's own stage seams. */
export function variantOptions(variant: ProposalVariant) {
  const options: Parameters<typeof search>[5] = {};
  const { expansionModel, expansionEffort, rerankModel } = variant;
  if (expansionModel === null) options.expansion = null;
  else if (expansionModel !== undefined || expansionEffort !== undefined)
    options.expansion = (query, key, transport, request) =>
      expand(
        query,
        key,
        transport,
        request,
        expansionModel ?? EXPANSION_MODEL,
        expansionEffort ?? EXPANSION_EFFORT,
      );
  if (rerankModel === null) {
    // Fused order stands: equal scores keep it, and nothing is cut by score.
    options.reranking = async (_query, documents) =>
      documents.map((_, index) => ({ index, score: 1 }));
    options.minimumScore = 0;
    options.abstention = null;
  } else if (rerankModel !== undefined)
    options.reranking = (query, documents, _model, key, transport, request) =>
      rerank(query, documents, rerankModel, key, { ...transport, variant: true }, request);
  return options;
}

type Attempt = {
  endpoint: string;
  payload: unknown;
  outcome: 'PENDING' | 'TRANSPORT_FAILED' | 'RESPONSE';
  status?: number;
  response?: unknown;
  elapsedMs: number;
  cost: number | null;
};

/**
 * Observe only bytes the production consumer reads, with no read-ahead.
 * `retainBytes` defaults to the largest search response budget (rerank, 2 MiB).
 * Prepare responses carry many 4096-dimension vectors and need a larger limit;
 * a body above the limit is discarded and its cost stays unknown.
 */
export function proposalObserver(originalFetch: typeof fetch, retainBytes = 2 * 1024 * 1024) {
  const requests: Attempt[] = [];
  const observedFetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const began = performance.now();
      const attempt: Attempt = {
        endpoint: String(url),
        payload: JSON.parse(String(init?.body)),
        outcome: 'PENDING',
        elapsedMs: 0,
        cost: null,
      };
      requests.push(attempt);
      let response: Response;
      try {
        response = await originalFetch(url, init);
      } catch (error) {
        attempt.outcome = 'TRANSPORT_FAILED';
        attempt.elapsedMs = performance.now() - began;
        throw error;
      }
      attempt.outcome = 'RESPONSE';
      attempt.status = response.status;
      attempt.elapsedMs = performance.now() - began;
      if (!response.body) return response;
      const reader = response.body.getReader();
      let parts: Uint8Array[] = [];
      let size = 0;
      let discarded = false;
      const discard = () => {
        discarded = true;
        parts = [];
      };
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const part = await reader.read();
              if (part.done) {
                if (!discarded) {
                  try {
                    const bytes = new Uint8Array(size);
                    let offset = 0;
                    for (const chunk of parts) {
                      bytes.set(chunk, offset);
                      offset += chunk.byteLength;
                    }
                    const value = JSON.parse(
                      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
                    );
                    attempt.response = value;
                    const cost = value?.usage?.cost;
                    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0)
                      attempt.cost = cost;
                  } catch {
                    // Incomplete or invalid usage stays explicitly unknown.
                  }
                }
                discard();
                controller.close();
              } else {
                size += part.value.byteLength;
                // Never retain a body above the observation limit.
                if (size > retainBytes) discard();
                if (!discarded) parts.push(part.value.slice());
                controller.enqueue(part.value);
              }
            } catch (error) {
              discard();
              controller.error(error);
            }
          },
          cancel(reason) {
            discard();
            return reader.cancel(reason);
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  return {
    requests,
    fetch: observedFetch,
    costs: () => ({
      knownCost: requests.reduce((sum, attempt) => sum + (attempt.cost ?? 0), 0),
      unknownCosts: requests.filter((attempt) => attempt.cost === null).length,
    }),
  };
}

/**
 * One real production search, with evaluation-only transport/usage observation.
 * The paid-call cache (from the environment, as in the CLI) sits above the
 * observer, so `requests` holds upstream attempts only and `usage` counts the
 * cached and paid calls per call type.
 */
export async function observeProposal(
  root: string,
  question: string,
  originalFetch: typeof fetch = fetch,
  credential = requireCredential,
  cache = new PaidCache(cacheDirectory()),
  variant: ProposalVariant = variantFromEnvironment(process.env),
) {
  const { requests, fetch: observedFetch, costs } = proposalObserver(originalFetch);
  const mark = cache.mark();
  const started = performance.now();
  try {
    const result = await search(root, readConfig(root), question, undefined, credential, {
      ...variantOptions(variant),
      cache,
      fetch: observedFetch,
      strict: true,
    });
    return {
      status: 'PASS',
      failure: undefined,
      result,
      requests,
      ...costs(),
      usage: costSince(cache, mark),
      elapsedMs: performance.now() - started,
    };
  } catch (error) {
    return {
      status: 'FAIL',
      result: undefined,
      failure: { code: error instanceof AppError ? error.code : 'EVALUATION_FAILED' },
      requests,
      ...costs(),
      usage: costSince(cache, mark),
      elapsedMs: performance.now() - started,
    };
  }
}

if (import.meta.main) {
  const [root, question] = Bun.argv.slice(2);
  if (!root || !question || Bun.argv.length !== 4) {
    process.stderr.write('Usage: bun proposal-observation.ts ROOT QUESTION\n');
    process.exitCode = 1;
  } else {
    const observation = await observeProposal(root, question);
    process.stdout.write(JSON.stringify(observation) + '\n');
    process.exitCode = observation.status === 'PASS' ? 0 : 1;
  }
}
