import { AppError, type Stage } from '@/src/errors';
import {
  needsErrorBody,
  networkFailure,
  providerError,
  readErrorBody,
  statusFailure,
  transientStatus,
} from '@/src/provider-errors';
import { begin } from '@/src/timings';

export type SearchTransportOptions = {
  deadline: number;
  maxBytes: number;
  code: 'EMBEDDING_FAILED' | 'RERANK_FAILED' | 'EXPANSION_FAILED' | 'JUDGE_FAILED';
  signal?: AbortSignal;
  /** Start the second request this many ms after the first while it is still pending. */
  hedgeAfter?: number;
  /** Per-request cut-off; defaults to ATTEMPT_LIMIT_MS. */
  attemptLimit?: number;
  /** The requested model, named in MODEL_UNAVAILABLE. */
  model?: string;
};
type Reason = 'transport' | 'invalid_response' | 'budget';
type Outcome =
  | { kind: 'value'; value: unknown }
  /** A transient failure: `error` is what the stage fails with if no request succeeds. */
  | { kind: 'retry'; error: AppError; delay: number }
  | { kind: 'fatal'; error: unknown };
type Attempt = { outcome: Promise<Outcome>; abort: () => void };

/** Each request is cut off after this long, or at the total deadline. */
export const ATTEMPT_LIMIT_MS = 10_000;
/** One stage sends at most this many requests: a hedge or a retry, never both. */
export const MAX_REQUESTS = 2;

function checkDeadline(deadline: number) {
  if (performance.now() >= deadline) throw new AppError('SEARCH_TIMEOUT');
}
function retryAfter(header: string | null): number {
  if (header === null) return 250;
  const seconds = Number(header);
  const duration =
    header.trim() !== '' && Number.isFinite(seconds) && seconds >= 0
      ? seconds * 1000
      : Date.parse(header) - Date.now();
  return Number.isFinite(duration) ? Math.max(250, duration) : 250;
}
function cancel(body: ReadableStream<Uint8Array> | null) {
  if (body && !body.locked) void body.cancel().catch(() => {});
}

// The timer races body reads as well as fetch: an uncooperative stream cannot
// keep search alive after the attempt deadline. Aborting settles the attempt at
// once and cancels its body. No provider text escapes here.
function startAttempt(
  url: string,
  init: RequestInit,
  request: typeof fetch,
  deadline: number,
  maxBytes: number,
  limit: number,
  failure: (reason: Reason) => AppError,
  stage: Stage,
  model: string | undefined,
  label = 'request',
): Attempt {
  const endHeaders = begin(label + ' headers');
  const endBody = begin(label + ' body');
  const controller = new AbortController();
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settle: ((outcome: Outcome) => void) | undefined;
  let done = false;
  // Aborted from outside: the stage's own abort reports why, so this is never shown.
  const transport: Outcome = { kind: 'retry', error: failure('transport'), delay: 250 };
  const timeout: Outcome = {
    kind: 'retry',
    error: new AppError('PROVIDER_TIMEOUT', { stage, reason: 'timeout' }),
    delay: 250,
  };
  const cleanup = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    controller.abort();
    if (reader) void reader.cancel().catch(() => {});
    else if (response) cancel(response.body);
  };
  const work = async (): Promise<Outcome> => {
    response = await request(url, { ...init, redirect: 'error', signal: controller.signal });
    endHeaders();
    if (controller.signal.aborted) {
      cancel(response.body);
      return transport;
    }
    if (!response.ok) {
      const { status } = response;
      const header = response.headers.get('Retry-After');
      if (transientStatus(status)) {
        cancel(response.body);
        return {
          kind: 'retry',
          error: statusFailure(status, stage, { retryAfter: header, model }),
          delay: retryAfter(header),
        };
      }
      let body: unknown;
      if (needsErrorBody(status) && response.body) {
        reader = response.body.getReader();
        body = await readErrorBody(reader);
        if (controller.signal.aborted) return transport;
      } else cancel(response.body);
      throw statusFailure(status, stage, { body, model });
    }
    const declared = response.headers.get('Content-Length');
    if (declared !== null && Number(declared) > maxBytes) throw failure('budget');
    const parts: Uint8Array[] = [];
    let length = 0;
    reader = response.body?.getReader();
    if (reader) {
      while (true) {
        const part = await reader.read();
        if (controller.signal.aborted) return transport;
        if (part.done) break;
        length += part.value.byteLength;
        if (length > maxBytes) throw failure('budget');
        parts.push(part.value);
      }
    }
    endBody();
    checkDeadline(deadline);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw failure('invalid_response');
    }
    // A 200 reply can still carry the provider's error object and status.
    const carried = providerError(value)?.status;
    if (carried !== undefined) {
      const error = statusFailure(carried, stage, { body: value, model });
      if (transientStatus(carried)) return { kind: 'retry', error, delay: 250 };
      throw error;
    }
    return { kind: 'value', value };
  };
  const outcome = Promise.race([
    work().catch((error): Outcome => {
      if (error instanceof AppError) return { kind: 'fatal', error };
      if (controller.signal.aborted) return transport;
      const network = networkFailure(error, stage);
      return network.code === 'TLS_FAILED'
        ? { kind: 'fatal', error: network }
        : { kind: 'retry', error: network, delay: 250 };
    }),
    new Promise<Outcome>((resolve) => {
      settle = resolve;
      timer = setTimeout(
        () => resolve(timeout),
        Math.ceil(Math.min(limit, deadline - performance.now())),
      );
    }),
  ]).finally(cleanup);
  return {
    outcome,
    abort: () => {
      settle?.(transport);
      cleanup();
    },
  };
}

// One stage sends at most MAX_REQUESTS requests. The second starts when the
// first fails transiently (after its retry delay) or, with `hedgeAfter`, when
// the first is still pending. The first success wins and the rest are aborted.
// A permanent failure from either request ends the stage.
export async function requestSearchJson(
  url: string,
  init: RequestInit,
  options: SearchTransportOptions,
  request: typeof fetch = fetch,
  sleep?: (ms: number) => Promise<unknown>,
): Promise<unknown> {
  const { deadline, maxBytes, code, signal, hedgeAfter } = options;
  const limit = options.attemptLimit ?? ATTEMPT_LIMIT_MS;
  const stage: Stage =
    code === 'EMBEDDING_FAILED'
      ? 'embedding'
      : code === 'EXPANSION_FAILED'
        ? 'expansion'
        : code === 'JUDGE_FAILED'
          ? 'judge'
          : 'rerank';
  const failure = (reason: Reason) => new AppError(code, { stage, reason });
  const checkActive = () => {
    checkDeadline(deadline);
    if (signal?.aborted) throw failure('transport');
  };
  checkActive();
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw failure('budget');
  const running = new Set<Attempt>();
  let started = 0;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
  let sleepTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const launch = () => {
    started++;
    running.add(
      startAttempt(
        url,
        init,
        request,
        deadline,
        maxBytes,
        limit,
        failure,
        stage,
        options.model,
        `${code.slice(0, code.indexOf('_')).toLowerCase()} attempt ${started}`,
      ),
    );
  };
  try {
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(failure('transport'));
      signal?.addEventListener('abort', onAbort, { once: true });
      deadlineTimer = setTimeout(
        () => reject(new AppError('SEARCH_TIMEOUT')),
        Math.ceil(deadline - performance.now()),
      );
    });
    stopped.catch(() => {});
    launch();
    let hedge: Promise<'hedge'> | undefined;
    if (hedgeAfter !== undefined && Number.isFinite(hedgeAfter) && hedgeAfter >= 0)
      hedge = new Promise((resolve) => {
        hedgeTimer = setTimeout(() => resolve('hedge'), hedgeAfter);
      });
    let wait: Promise<'retry'> | undefined;
    while (true) {
      const event = await Promise.race<'hedge' | 'retry' | { attempt: Attempt; outcome: Outcome }>([
        stopped,
        ...[...running].map((attempt) => attempt.outcome.then((outcome) => ({ attempt, outcome }))),
        ...(hedge ? [hedge] : []),
        ...(wait ? [wait] : []),
      ]);
      checkActive();
      if (event === 'hedge') {
        hedge = undefined;
        if (started < MAX_REQUESTS && running.size) launch();
        continue;
      }
      if (event === 'retry') {
        wait = undefined;
        launch();
        continue;
      }
      const { attempt, outcome } = event;
      running.delete(attempt);
      if (outcome.kind === 'value') return outcome.value;
      if (outcome.kind === 'fatal') throw outcome.error;
      // The other request may still succeed.
      if (running.size) continue;
      if (started >= MAX_REQUESTS || outcome.delay >= deadline - performance.now())
        throw outcome.error;
      // A retry replaces the hedge; one stage never sends a third request.
      clearTimeout(hedgeTimer);
      hedge = undefined;
      wait = (
        sleep
          ? sleep(outcome.delay)
          : new Promise<void>((resolve) => {
              sleepTimer = setTimeout(resolve, outcome.delay);
            })
      ).then(
        () => 'retry' as const,
        () => {
          throw failure('transport');
        },
      );
      wait.catch(() => {});
    }
  } catch (error) {
    checkActive();
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
    clearTimeout(hedgeTimer);
    clearTimeout(sleepTimer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    for (const attempt of running) attempt.abort();
  }
}
