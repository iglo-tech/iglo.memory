import { check, object } from '@/scripts/retrieval-eval/corpus';

/** Frozen USD prices per token. Bounds use these; known costs come from responses. */
export type Prices = {
  embedding: Record<string, number>;
  chat: Record<string, { prompt: number; completion: number }>;
  rerank: Record<string, number>;
};
export type CapturedAttempt = {
  endpoint: string;
  payload: unknown;
  outcome: string;
  status?: number;
  cost: number | null;
};
export type Charge = {
  knownUsd: number;
  boundedUsd: number;
  unknownAttempts: number;
  boundViolations: number;
  attempts: number;
};

const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const price = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0;

export function validatePrices(value: unknown): Prices {
  const root = object(value);
  const embedding = object(root.embedding),
    chat = object(root.chat),
    rerank = object(root.rerank);
  check(
    Object.values(embedding).every(price) && Object.values(rerank).every(price),
    'Invalid frozen token prices',
  );
  for (const row of Object.values(chat)) {
    const item = object(row);
    check(price(item.prompt) && price(item.completion), 'Invalid frozen chat prices');
  }
  return value as Prices;
}

/**
 * Conservative upper bound for one attempt, from the request the product sent.
 * Every tokenizer used here emits at least one UTF-8 byte per token, so request
 * bytes bound input tokens; the JSON envelope covers template tokens. Voyage
 * bills the query once per document, so the query is charged per document too.
 */
export function attemptBound(
  attempt: Pick<CapturedAttempt, 'endpoint' | 'payload'>,
  prices: Prices,
) {
  const payload = object(attempt.payload);
  const model = payload.model;
  check(typeof model === 'string', 'Captured request has no model');
  const size = bytes(JSON.stringify(payload));
  const path = new URL(attempt.endpoint).pathname;
  if (path.endsWith('/embeddings')) {
    const rate = prices.embedding[model];
    check(rate !== undefined, `No frozen price for ${model}`);
    return size * rate;
  }
  if (path.endsWith('/chat/completions')) {
    const rate = prices.chat[model];
    check(rate !== undefined, `No frozen price for ${model}`);
    check(
      Number.isSafeInteger(payload.max_tokens) && Number(payload.max_tokens) > 0,
      'Chat request has no output limit; its cost cannot be bounded',
    );
    return size * rate.prompt + Number(payload.max_tokens) * rate.completion;
  }
  if (path.endsWith('/rerank')) {
    const rate = prices.rerank[model];
    check(rate !== undefined, `No frozen price for ${model}`);
    check(
      typeof payload.query === 'string' && Array.isArray(payload.documents),
      'Invalid captured rerank request',
    );
    return (size + bytes(payload.query) * payload.documents.length) * rate;
  }
  throw new Error(`Unknown paid endpoint: ${path}`);
}

/**
 * Known attempts count their billed `usage.cost`. Unknown attempts (transport
 * failures, error statuses, unreadable bodies) count their upper bound, so an
 * unknown bill never stops accounting. A known cost above its bound is recorded
 * as a violation: the bound model would then be unproven.
 */
export function chargeAttempts(attempts: CapturedAttempt[], prices: Prices): Charge {
  const charge: Charge = {
    knownUsd: 0,
    boundedUsd: 0,
    unknownAttempts: 0,
    boundViolations: 0,
    attempts: attempts.length,
  };
  for (const attempt of attempts) {
    const bound = attemptBound(attempt, prices);
    if (attempt.cost === null) {
      charge.unknownAttempts++;
      charge.boundedUsd += bound;
    } else {
      check(Number.isFinite(attempt.cost) && attempt.cost >= 0, 'Invalid known cost');
      charge.knownUsd += attempt.cost;
      if (attempt.cost > bound) charge.boundViolations++;
    }
  }
  return charge;
}
export const chargeTotal = (charge: Pick<Charge, 'knownUsd' | 'boundedUsd'>) =>
  charge.knownUsd + charge.boundedUsd;

/**
 * Hard cap over the whole run. A unit is admitted only if everything already
 * charged plus the unit's worst-case reservation stays within the cap.
 * Interrupted units stay charged at their full reservation.
 */
export class SpendingCap {
  private charged = 0;
  constructor(readonly capUsd: number) {
    check(Number.isFinite(capUsd) && capUsd > 0, 'Invalid spending cap');
  }
  get spentUsd() {
    return this.charged;
  }
  admits(reservationUsd: number) {
    check(Number.isFinite(reservationUsd) && reservationUsd > 0, 'Invalid reservation');
    return this.charged + reservationUsd <= this.capUsd;
  }
  charge(usd: number) {
    check(Number.isFinite(usd) && usd >= 0, 'Invalid charge');
    this.charged += usd;
  }
}

/** Public price lookup; it needs no key and bills nothing. */
export async function currentPrices(
  models: { embedding: string[]; chat: string[]; rerank: string[] },
  request: typeof fetch = fetch,
) {
  const read = async (model: string) => {
    const response = await request(`https://openrouter.ai/api/v1/models/${model}/endpoints`);
    check(response.ok, `Price lookup failed for ${model}`);
    const endpoints = object(object(await response.json()).data).endpoints;
    check(Array.isArray(endpoints) && endpoints.length > 0, `No endpoints listed for ${model}`);
    let prompt = 0,
      completion = 0;
    // Routing may pick any endpoint and any tier: take the highest listed price.
    for (const item of endpoints) {
      const pricing = object(object(item).pricing);
      const tiers = [pricing, ...(Array.isArray(pricing.overrides) ? pricing.overrides : [])];
      for (const tier of tiers) {
        prompt = Math.max(prompt, Number(object(tier).prompt));
        completion = Math.max(completion, Number(object(tier).completion ?? 0));
      }
    }
    // A zero or missing price would hide a paid model behind a free one.
    check(
      Number.isFinite(prompt) && prompt > 0 && Number.isFinite(completion),
      `Invalid price for ${model}`,
    );
    return { prompt, completion };
  };
  const result: Prices = { embedding: {}, chat: {}, rerank: {} };
  for (const model of models.embedding) result.embedding[model] = (await read(model)).prompt;
  for (const model of models.chat) {
    const price = await read(model);
    check(price.completion > 0, `Invalid price for ${model}`);
    result.chat[model] = price;
  }
  for (const model of models.rerank) result.rerank[model] = (await read(model)).prompt;
  return result;
}

/** Bounds stay valid only while no listed price exceeds its frozen value. */
/**
 * Frozen models whose current price is above the frozen one. With `inUse`,
 * only the models this run calls are compared: a variant run never looks up
 * the frozen expansion or rerank model it replaces.
 */
export function priceIncreases(
  frozen: Prices,
  current: Prices,
  inUse?: { embedding: string[]; chat: string[]; rerank: string[] },
) {
  const used = (kind: keyof Prices, model: string) => !inUse || inUse[kind].includes(model);
  const increases: string[] = [];
  for (const [model, rate] of Object.entries(frozen.embedding))
    if (used('embedding', model) && !(current.embedding[model]! <= rate)) increases.push(model);
  for (const [model, rate] of Object.entries(frozen.rerank))
    if (used('rerank', model) && !(current.rerank[model]! <= rate)) increases.push(model);
  for (const [model, rate] of Object.entries(frozen.chat)) {
    if (!used('chat', model)) continue;
    const now = current.chat[model];
    if (!now || !(now.prompt <= rate.prompt) || !(now.completion <= rate.completion))
      increases.push(model);
  }
  return increases;
}
