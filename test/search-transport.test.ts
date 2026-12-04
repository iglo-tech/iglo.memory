// check.sh: serial
import { expect, test } from 'bun:test';
import { embed, SEARCH_EMBEDDING_HEDGE_MS } from '@/src/embedding';
import { errorResponse } from '@/src/errors';
import { requestSearchJson } from '@/src/search-transport';

function request(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(handler, { preconnect: fetch.preconnect });
}
const options = () => ({
  deadline: performance.now() + 30_000,
  maxBytes: 1024,
  code: 'EMBEDDING_FAILED' as const,
});

test('query transport retries only transient failures, twice, honoring Retry-After', async () => {
  for (const first of [429, 500, 599, 'network']) {
    let calls = 0;
    const waits: number[] = [];
    const signals: AbortSignal[] = [];
    const result = await requestSearchJson(
      'https://test.invalid',
      {},
      options(),
      request(async (_, init) => {
        signals.push(init!.signal!);
        expect(init!.redirect).toBe('error');
        if (++calls === 1) {
          if (first === 'network') throw new TypeError('SECRET_NETWORK');
          return new Response('SECRET', {
            status: first as number,
            headers: { 'Retry-After': '2' },
          });
        }
        return Response.json({ ok: true });
      }),
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(result).toEqual({ ok: true });
    expect(calls).toBe(2);
    expect(waits).toEqual([first === 'network' ? 250 : 2000]);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  }
  let calls = 0;
  await expect(
    requestSearchJson(
      'https://test.invalid',
      {},
      options(),
      request(async () => {
        calls++;
        return new Response('SECRET', { status: 503 });
      }),
      async () => {},
    ),
  ).rejects.toMatchObject({
    code: 'PROVIDER_UNAVAILABLE',
    details: { stage: 'embedding', reason: 'provider' },
  });
  expect(calls).toBe(2);
});

test('permanent responses and malformed JSON are terminal and redact diagnostics', async () => {
  const codes: Record<number, string> = {
    200: 'EMBEDDING_FAILED',
    400: 'EMBEDDING_FAILED',
    401: 'API_KEY_REJECTED',
    402: 'CREDITS_EXHAUSTED',
    403: 'API_KEY_REJECTED',
    404: 'MODEL_UNAVAILABLE',
    422: 'EMBEDDING_FAILED',
  };
  for (const [status, code] of Object.entries(codes).map(([s, c]) => [Number(s), c] as const)) {
    let calls = 0;
    try {
      await requestSearchJson(
        'https://test.invalid',
        {},
        options(),
        request(async () => {
          calls++;
          return new Response('PROVIDER_SECRET', { status });
        }),
      );
      throw new Error('Expected failure');
    } catch (error) {
      const result = errorResponse(error);
      expect(result.error.code as string).toBe(code);
      expect(result.error.retryable).toBe(status === 200); // An invalid reply may be a glitch.
      expect(JSON.stringify(result)).not.toContain('PROVIDER_SECRET');
    }
    expect(calls).toBe(1);
  }
});

test('bounded bodies cancel oversized declared and streamed responses without retry', async () => {
  for (const declared of [true, false]) {
    let cancelled = false;
    let calls = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1025));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      requestSearchJson(
        'https://test.invalid',
        {},
        options(),
        request(async () => {
          calls++;
          return new Response(stream, { headers: declared ? { 'Content-Length': '1025' } : {} });
        }),
      ),
    ).rejects.toMatchObject({ code: 'EMBEDDING_FAILED', details: { reason: 'budget' } });
    expect(calls).toBe(1);
    expect(cancelled).toBe(true);
  }
});

test('total deadline bounds stalled fetch and body, with cancellation and timeout precedence', async () => {
  for (const stalled of ['fetch', 'body']) {
    let signal: AbortSignal | undefined;
    let cancelled = false;
    const started = performance.now();
    await expect(
      requestSearchJson(
        'https://test.invalid',
        {},
        { ...options(), deadline: started + 25 },
        request(async (_, init) => {
          signal = init!.signal!;
          if (stalled === 'fetch') return new Promise<Response>(() => {});
          return new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
          );
        }),
      ),
    ).rejects.toMatchObject({ code: 'SEARCH_TIMEOUT' });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(signal!.aborted).toBe(true);
    if (stalled === 'body') expect(cancelled).toBe(true);
  }
  let calls = 0;
  await expect(
    requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), deadline: performance.now() - 1 },
      request(async () => {
        calls++;
        return Response.json({});
      }),
    ),
  ).rejects.toMatchObject({ code: 'SEARCH_TIMEOUT' });
  expect(calls).toBe(0);
});

test('retry delay that cannot fit prevents another request; stalled injected sleep is bounded', async () => {
  let calls = 0;
  await expect(
    requestSearchJson(
      'https://test.invalid',
      {},
      options(),
      request(async () => {
        calls++;
        return new Response('', { status: 429, headers: { 'Retry-After': '60' } });
      }),
      async () => {
        throw new Error('Must not sleep');
      },
    ),
  ).rejects.toMatchObject({
    code: 'RATE_LIMITED',
    details: { stage: 'embedding', reason: 'rate_limit', retryAfterSeconds: 60 },
  });
  expect(calls).toBe(1);
  calls = 0;
  await expect(
    requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), deadline: performance.now() + 300 },
      request(async () => {
        calls++;
        throw new TypeError('SECRET');
      }),
      async () => new Promise(() => {}),
    ),
  ).rejects.toMatchObject({ code: 'SEARCH_TIMEOUT' });
  expect(calls).toBe(1);
});

test('search embedding validates shape once and preserves prepare retry behavior', async () => {
  for (const body of [
    { data: [] },
    { data: [{ index: 0, embedding: [0, 0] }] },
    { data: [{ index: 1, embedding: [1, 0] }] },
  ]) {
    let calls = 0;
    await expect(
      embed(
        ['a'],
        'model',
        'SECRET_KEY',
        2,
        request(async () => {
          calls++;
          return Response.json(body);
        }),
        async () => {},
        { deadline: performance.now() + 30_000 },
      ),
    ).rejects.toMatchObject({
      code: 'EMBEDDING_FAILED',
      details: { stage: 'embedding', reason: 'invalid_response' },
    });
    expect(calls).toBe(1);
  }
  let calls = 0;
  const vectors = await embed(
    ['a'],
    'model',
    'key',
    2,
    request(async () => {
      calls++;
      return calls < 4
        ? new Response('', { status: 500 })
        : Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
    }),
    async () => {},
  );
  expect(calls).toBe(4);
  expect(vectors).toEqual([[1, 0]]);
});

test('caller cancellation settles stalled fetch and body without a second request', async () => {
  for (const stalled of ['fetch', 'body']) {
    const controller = new AbortController();
    let calls = 0;
    let signal: AbortSignal | undefined;
    let cancelled = false;
    const started = performance.now();
    const result = requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), signal: controller.signal, code: 'EXPANSION_FAILED' },
      request(async (_, init) => {
        calls++;
        signal = init!.signal!;
        if (stalled === 'fetch') return new Promise<Response>(() => {});
        return new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
        );
      }),
    );
    await Bun.sleep(10);
    controller.abort(new Error('PRIVATE_CAUSE'));
    await expect(result).rejects.toMatchObject({
      code: 'EXPANSION_FAILED',
      details: { stage: 'expansion', reason: 'transport' },
    });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(calls).toBe(1);
    expect(signal!.aborted).toBe(true);
    if (stalled === 'body') expect(cancelled).toBe(true);
  }
});

test('caller cancellation interrupts default and uncooperative injected retry waits', async () => {
  for (const injected of [false, true]) {
    const controller = new AbortController();
    let calls = 0;
    const result = requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), signal: controller.signal },
      request(async () => {
        calls++;
        return new Response('', { status: 429, headers: { 'Retry-After': '9' } });
      }),
      injected ? async () => new Promise(() => {}) : undefined,
    );
    await Bun.sleep(10);
    controller.abort();
    await expect(result).rejects.toMatchObject({
      code: 'EMBEDDING_FAILED',
      details: { reason: 'transport' },
    });
    expect(calls).toBe(1);
  }
});

test('pre-aborted embedding makes no request and an expired deadline wins over cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const fetcher = request(async () => {
    calls++;
    return Response.json({});
  });
  await expect(
    embed(['a'], 'model', 'key', 2, fetcher, undefined, {
      deadline: performance.now() + 30_000,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ code: 'EMBEDDING_FAILED', details: { reason: 'transport' } });
  await expect(
    requestSearchJson(
      'https://test.invalid',
      {},
      {
        ...options(),
        deadline: performance.now() - 1,
        signal: controller.signal,
      },
      fetcher,
    ),
  ).rejects.toMatchObject({ code: 'SEARCH_TIMEOUT' });
  expect(calls).toBe(0);
});

test('cancelled default retry timer does not keep a CLI process alive', async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `
    import { requestSearchJson } from '@/src/search-transport';
    const controller = new AbortController();
    const request = async () => new Response('', { status: 429, headers: { 'Retry-After': '9' } });
    const pending = requestSearchJson('https://test.invalid', {}, {
      deadline: performance.now() + 30000, maxBytes: 1024,
      code: 'EMBEDDING_FAILED', signal: controller.signal,
    }, request);
    setTimeout(() => controller.abort(), 20);
    try { await pending; process.exitCode = 1; }
    catch (error) { process.exitCode = error.code === 'EMBEDDING_FAILED' ? 0 : 2; }
  `,
    ],
    { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
  );
  const timeout = setTimeout(() => child.kill(), 2000);
  try {
    expect(await child.exited).toBe(0);
  } finally {
    clearTimeout(timeout);
    child.kill();
  }
});

const stalledBody = (onCancel: () => void) =>
  new Response(
    new ReadableStream<Uint8Array>({
      cancel() {
        onCancel();
      },
    }),
  );

test('a hedge after a slow first request wins and the loser is aborted mid-body', async () => {
  for (const stalled of ['fetch', 'body']) {
    const signals: AbortSignal[] = [];
    let cancelled = false;
    const started = performance.now();
    const result = await requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), hedgeAfter: 30 },
      request(async (_, init) => {
        signals.push(init!.signal!);
        if (signals.length === 1)
          return stalled === 'fetch'
            ? new Promise<Response>(() => {})
            : stalledBody(() => {
                cancelled = true;
              });
        return Response.json({ hedge: true });
      }),
    );
    expect(result).toEqual({ hedge: true });
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    if (stalled === 'body') expect(cancelled).toBe(true);
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
    expect(performance.now() - started).toBeLessThan(1000);
  }
});

test('a fast first request sends no hedge, and a late first success beats the hedge', async () => {
  let calls = 0;
  expect(
    await requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), hedgeAfter: 50 },
      request(async () => {
        calls++;
        return Response.json({ first: true });
      }),
    ),
  ).toEqual({ first: true });
  await Bun.sleep(80);
  expect(calls).toBe(1);
  const signals: AbortSignal[] = [];
  expect(
    await requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), hedgeAfter: 10 },
      request(async (_, init) => {
        signals.push(init!.signal!);
        if (signals.length === 1) {
          await Bun.sleep(40);
          return Response.json({ first: true });
        }
        return new Promise<Response>(() => {});
      }),
    ),
  ).toEqual({ first: true });
  expect(signals).toHaveLength(2);
  expect(signals[1]!.aborted).toBe(true);
});

test('both requests slow: per-request limit fails the stage, the deadline wins over it', async () => {
  let calls = 0;
  const signals: AbortSignal[] = [];
  const stall = request(async (_, init) => {
    calls++;
    signals.push(init!.signal!);
    return new Promise<Response>(() => {});
  });
  const started = performance.now();
  await expect(
    requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), hedgeAfter: 20, attemptLimit: 60 },
      stall,
    ),
  ).rejects.toMatchObject({
    code: 'PROVIDER_TIMEOUT',
    details: { stage: 'embedding', reason: 'timeout' },
  });
  // The hedge starts at 20 ms and is cut off at 80 ms; no third request follows.
  expect(performance.now() - started).toBeGreaterThanOrEqual(75);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(calls).toBe(2);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  calls = 0;
  signals.length = 0;
  await expect(
    requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), deadline: performance.now() + 60, hedgeAfter: 20 },
      stall,
    ),
  ).rejects.toMatchObject({ code: 'SEARCH_TIMEOUT' });
  expect(calls).toBe(2);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
});

test('a stage never sends a third request, whether the hedge or the retry came second', async () => {
  // First pending, hedge fails transiently: wait for the first, then stop.
  let calls = 0;
  await expect(
    requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), hedgeAfter: 10, attemptLimit: 50 },
      request(async () => {
        if (++calls === 1) return new Promise<Response>(() => {});
        return new Response('', { status: 503 });
      }),
      async () => {},
    ),
  ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT', details: { reason: 'timeout' } });
  await Bun.sleep(30);
  expect(calls).toBe(2);
  // First fails before the hedge delay: the retry replaces the hedge.
  calls = 0;
  const waits: number[] = [];
  await expect(
    requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), hedgeAfter: 20, attemptLimit: 80 },
      request(async () => {
        if (++calls === 1) return new Response('', { status: 429 });
        return new Promise<Response>(() => {});
      }),
      async (ms) => {
        waits.push(ms);
      },
    ),
  ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT', details: { reason: 'timeout' } });
  await Bun.sleep(40);
  expect(calls).toBe(2);
  expect(waits).toEqual([250]);
  // A transient first failure after the hedge started also sends nothing more.
  calls = 0;
  expect(
    await requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), hedgeAfter: 10 },
      request(async () => {
        if (++calls === 1) {
          await Bun.sleep(30);
          return new Response('', { status: 500 });
        }
        await Bun.sleep(60);
        return Response.json({ hedge: true });
      }),
      async () => {
        throw new Error('Must not sleep');
      },
    ),
  ).toEqual({ hedge: true });
  expect(calls).toBe(2);
});

test('a permanent hedge failure ends the stage and aborts the pending request', async () => {
  const signals: AbortSignal[] = [];
  await expect(
    requestSearchJson(
      'https://test.invalid',
      {},
      { ...options(), hedgeAfter: 10 },
      request(async (_, init) => {
        signals.push(init!.signal!);
        if (signals.length === 1) return new Promise<Response>(() => {});
        return new Response('PROVIDER_SECRET', { status: 400 });
      }),
    ),
  ).rejects.toMatchObject({ code: 'EMBEDDING_FAILED', details: { reason: 'provider' } });
  expect(signals).toHaveLength(2);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
});

test('caller cancellation aborts the first request and its hedge', async () => {
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  const pending = requestSearchJson(
    'https://test.invalid',
    {},
    { ...options(), signal: controller.signal, hedgeAfter: 5 },
    request(async (_, init) => {
      signals.push(init!.signal!);
      return new Promise<Response>(() => {});
    }),
  );
  await Bun.sleep(30);
  controller.abort();
  await expect(pending).rejects.toMatchObject({
    code: 'EMBEDDING_FAILED',
    details: { reason: 'transport' },
  });
  expect(signals).toHaveLength(2);
  expect(signals.every((signal) => signal.aborted)).toBe(true);
});

test('search embedding hedges after SEARCH_EMBEDDING_HEDGE_MS by default', async () => {
  expect(SEARCH_EMBEDDING_HEDGE_MS).toBe(750);
  const sent: number[] = [];
  const started = performance.now();
  const vectors = await embed(
    ['a'],
    'model',
    'key',
    2,
    request(async () => {
      sent.push(performance.now() - started);
      if (sent.length === 1) return new Promise<Response>(() => {});
      return Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
    }),
    undefined,
    { deadline: performance.now() + 30_000 },
  );
  expect(vectors).toEqual([[1, 0]]);
  expect(sent).toHaveLength(2);
  expect(sent[1]!).toBeGreaterThanOrEqual(740);
  expect(sent[1]!).toBeLessThan(1750);
});
