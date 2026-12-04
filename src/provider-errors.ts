import { AppError, type Stage } from '@/src/errors';
import { record } from '@/src/files';

/**
 * Classifies provider failures into the agent-facing codes of src/errors.ts
 * (docs/how-it-works.md, "Errors"). Provider text is read only to classify:
 * it is never copied into an error.
 */
export const STAGE_CODE = {
  embedding: 'EMBEDDING_FAILED',
  rerank: 'RERANK_FAILED',
  expansion: 'EXPANSION_FAILED',
  judge: 'JUDGE_FAILED',
} as const;

/** Statuses worth one more request: timeout, rate limit and server errors. */
export function transientStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/** The longest wait a Retry-After header is believed for: one hour. */
export const MAX_RETRY_AFTER_MS = 3_600_000;
// RFC 9110 IMF-fixdate, the only HTTP-date form senders may generate.
const IMF_FIXDATE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
/**
 * The wait a Retry-After header asks for, in ms, capped at MAX_RETRY_AFTER_MS:
 * delta-seconds (digits only) or an IMF-fixdate. Anything else ("1.5", "-5",
 * other date forms) is undefined, as if the header were absent.
 */
export function retryAfterMs(header: string | null | undefined, now = Date.now()) {
  const value = header?.trim();
  if (!value) return undefined;
  let ms: number;
  if (/^\d+$/.test(value)) ms = Number(value) * 1000;
  else if (IMF_FIXDATE.test(value)) ms = Math.max(0, Date.parse(value) - now);
  else return undefined;
  return Number.isFinite(ms) ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
}
/** Whole seconds from a Retry-After header; see retryAfterMs. */
export function retryAfterSeconds(header: string | null | undefined, now = Date.now()) {
  const ms = retryAfterMs(header, now);
  return ms === undefined ? undefined : Math.ceil(ms / 1000);
}

// Bun fetch errors carry a code: ENOTFOUND for DNS, ECONNREFUSED, and the
// OpenSSL verification codes (DEPTH_ZERO_SELF_SIGNED_CERT, CERT_HAS_EXPIRED…).
const TLS = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|TLS|SSL|HOSTNAME|ALTNAME|ISSUER/i;
const DNS = /^(ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL|EAI_NODATA|DNSException)$/i;
const OFFLINE = /^(ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN)$/i;
const CONNECTION =
  /^(ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|ConnectionRefused|ConnectionClosed|FailedToOpenSocket)$/i;

/** The failure a thrown fetch error means. Its text is never kept. */
export function networkFailure(error: unknown, stage: Stage): AppError {
  const fields = record(error) ? error : {};
  const code = typeof fields.code === 'string' ? fields.code : '';
  const name = typeof fields.name === 'string' ? fields.name : '';
  if (name === 'TimeoutError' || code === 'ETIMEDOUT')
    return new AppError('PROVIDER_TIMEOUT', { stage, reason: 'timeout' });
  if (TLS.test(code)) return new AppError('TLS_FAILED', { stage, reason: 'tls' });
  const reason = DNS.test(code)
    ? 'dns'
    : OFFLINE.test(code)
      ? 'offline'
      : CONNECTION.test(code)
        ? 'connection'
        : 'network';
  return new AppError('NETWORK_UNAVAILABLE', { stage, reason });
}

/** The provider's `error` object, from an error reply or a 200 reply that carries one. */
export function providerError(body: unknown) {
  if (!record(body) || !record(body.error)) return undefined;
  const { code, message, metadata } = body.error;
  return {
    status: Number.isInteger(code) && (code as number) >= 400 ? (code as number) : undefined,
    message: typeof message === 'string' ? message : '',
    metadata: record(metadata) ? metadata : undefined,
  };
}

const MODEL_MISSING =
  /not a valid model|no endpoints? found|model\b.{0,80}\b(not found|does not exist|not available|unavailable|not supported|deprecated|retired|discontinued|no longer)/i;

/**
 * The failure an HTTP error status means. `body` is the parsed error reply
 * when it was read (400 and 403 need it to tell a model or moderation refusal
 * from a bad request or key).
 */
export function statusFailure(
  status: number,
  stage: Stage,
  options: { retryAfter?: string | null; body?: unknown; model?: string } = {},
): AppError {
  const error = providerError(options.body);
  const model = options.model ? { model: options.model } : {};
  const wait = retryAfterSeconds(options.retryAfter);
  const after = wait === undefined ? {} : { retryAfterSeconds: wait };
  if (status === 401) return new AppError('API_KEY_REJECTED', { stage, reason: 'unauthorized' });
  if (status === 402) return new AppError('CREDITS_EXHAUSTED', { stage, reason: 'credits' });
  if (status === 403) {
    // OpenRouter answers 403 when a moderated model flags the input.
    if (error?.metadata && ('flagged_input' in error.metadata || 'reasons' in error.metadata))
      return new AppError(STAGE_CODE[stage], { stage, reason: 'input_flagged' }, status);
    return new AppError('API_KEY_REJECTED', { stage, reason: 'forbidden' });
  }
  if (
    status === 404 ||
    status === 410 ||
    (status === 400 && MODEL_MISSING.test(error?.message ?? ''))
  )
    return new AppError('MODEL_UNAVAILABLE', { stage, reason: 'model', ...model }, status);
  if (status === 408)
    return new AppError('PROVIDER_TIMEOUT', { stage, reason: 'timeout', ...after });
  if (status === 429)
    return new AppError('RATE_LIMITED', { stage, reason: 'rate_limit', ...after });
  if (status >= 500 && status <= 599)
    return new AppError('PROVIDER_UNAVAILABLE', { stage, reason: 'provider', ...after });
  return new AppError(STAGE_CODE[stage], { stage, reason: 'provider' }, status);
}

/**
 * Whether `status` needs the reply body to be classified: 403 (key or
 * moderation) always, 400 (unknown model or bad input) where `prepare` would
 * otherwise split batches to isolate an input the model never accepts.
 */
export function needsErrorBody(status: number, invalidModelMatters = false) {
  return status === 403 || (invalidModelMatters && status === 400);
}

/**
 * Reads at most `limit` bytes of an error reply, for at most `waitMs`, and
 * parses it; anything else is undefined and the rest of the body is cancelled.
 */
export async function readErrorBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit = 16 * 1024,
  waitMs = 1000,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), waitMs);
  });
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await Promise.race([reader.read(), expired]);
      if (part === 'expired') return undefined;
      if (part.done) break;
      length += part.value.byteLength;
      if (length > limit) return undefined;
      parts.push(part.value);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}
