import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config } from '@/src/config';
import { credentialStatus } from '@/src/credentials';
import { embed, retryDelay } from '@/src/embedding';
import { MAX_RETRY_AFTER_MS, retryAfterMs, retryAfterSeconds } from '@/src/provider-errors';
import { AppError, ERROR_CODES, errorResponse } from '@/src/errors';
import { withIndexLock } from '@/src/lock';
import { prepare } from '@/src/prepare';
import { search, status } from '@/src/search';
import { cleanup, fixture, repository } from '@/test/helpers';
afterEach(cleanup);

// Every failure here is simulated with a stubbed transport: no request leaves
// the process. KEY and BODY must never appear in any error.
const KEY = 'sk-or-FAKE-KEY-never-printed';
const BODY = 'PROVIDER_BODY_SECRET';
const config: Config = {
  project: 'fixture',
  embedding: { model: 'openai/text-embedding-3-small' },
};
const quiet = { expansion: null, minimumScore: 0, abstention: null, judging: null } as const;

async function prepared(notes: Record<string, string> = { 'a.md': '# Deploy\nMerge, then tag.' }) {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  for (const [name, text] of Object.entries(notes))
    writeFileSync(join(root, '.agent/knowledge', name), text);
  await prepare(
    root,
    config,
    async (inputs) => inputs.map(() => [1, 0]),
    () => KEY,
  );
  return root;
}
type Route = (body: Record<string, unknown>) => Response | Promise<Response>;
/** A provider stub routed by endpoint; unrouted endpoints answer correctly. */
function provider(routes: { embeddings?: Route; rerank?: Route } = {}) {
  const calls: string[] = [];
  const request = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).slice(String(url).lastIndexOf('/') + 1);
      calls.push(path);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (path === 'embeddings')
        return routes.embeddings
          ? routes.embeddings(body)
          : Response.json({
              data: (body.input as string[]).map((_, index) => ({ index, embedding: [1, 0] })),
            });
      if (path === 'rerank') {
        if (routes.rerank) return routes.rerank(body);
        const documents = body.documents as string[];
        return Response.json({
          model: body.model,
          results: documents.map((text, index) => ({
            index,
            relevance_score: 0.9 - index / 100,
            document: { text },
          })),
        });
      }
      throw new Error('unexpected endpoint ' + path);
    },
    { preconnect: () => {} },
  ) as typeof fetch;
  return { calls, request };
}
const reply =
  (code: number, headers: Record<string, string> = {}, body = BODY) =>
  () =>
    new Response(body, { status: code, headers });
const thrown =
  (code: string, name = 'TypeError') =>
  () => {
    throw Object.assign(new TypeError(`${code}: ${BODY}`), { code, name });
  };
/** The agent-facing contract every error must meet. */
function checkDescription(error: unknown) {
  const response = errorResponse(error);
  const { message, action, retryable, retryAfterSeconds } = response.error;
  expect(message.length).toBeGreaterThan(0);
  expect(message).not.toContain('\n');
  expect(action.length).toBeGreaterThan(0);
  expect(typeof retryable).toBe('boolean');
  if (retryable) expect(retryAfterSeconds).toBeGreaterThanOrEqual(0);
  else expect(retryAfterSeconds).toBeUndefined();
  const text = JSON.stringify(response);
  expect(text).not.toContain(KEY);
  expect(text).not.toContain(BODY);
  return response.error;
}

test('every code has a one-line message, an action and a retry verdict', () => {
  for (const code of ERROR_CODES) {
    const described = checkDescription(new AppError(code));
    expect(described.code).toBe(code);
  }
  expect(checkDescription(new Error(KEY))).toMatchObject({ code: 'INTERNAL_ERROR' });
});

test('search: network, key, credit, rate-limit and provider failures get distinct codes', async () => {
  const root = await prepared();
  const cases: [Route, Record<string, unknown>, number][] = [
    [thrown('ENOTFOUND'), { code: 'NETWORK_UNAVAILABLE', reason: 'dns', retryable: true }, 2],
    [thrown('ECONNREFUSED'), { code: 'NETWORK_UNAVAILABLE', reason: 'connection' }, 2],
    [thrown('ENETUNREACH'), { code: 'NETWORK_UNAVAILABLE', reason: 'offline' }, 2],
    // A certificate problem does not go away on retry: one request.
    [thrown('DEPTH_ZERO_SELF_SIGNED_CERT'), { code: 'TLS_FAILED', retryable: false }, 1],
    [reply(401), { code: 'API_KEY_REJECTED', reason: 'unauthorized', retryable: false }, 1],
    [reply(403), { code: 'API_KEY_REJECTED', reason: 'forbidden' }, 1],
    [reply(402), { code: 'CREDITS_EXHAUSTED', retryable: false }, 1],
    // Longer than the search has left: no second request, and the wait is reported.
    [
      reply(429, { 'Retry-After': '120' }),
      { code: 'RATE_LIMITED', retryable: true, retryAfterSeconds: 120 },
      1,
    ],
    [reply(500), { code: 'PROVIDER_UNAVAILABLE', retryable: true, retryAfterSeconds: 30 }, 2],
    [reply(503, { 'Retry-After': '1' }), { code: 'PROVIDER_UNAVAILABLE', retryAfterSeconds: 1 }, 2],
    [reply(404), { code: 'MODEL_UNAVAILABLE', model: config.embedding.model, retryable: false }, 1],
    // A 200 reply that carries the provider's error is that error.
    [
      () => Response.json({ error: { code: 402, message: BODY } }),
      { code: 'CREDITS_EXHAUSTED' },
      1,
    ],
  ];
  for (const [route, expected, requests] of cases) {
    const { calls, request } = provider({ embeddings: route });
    const failure = await search(root, config, 'merge', undefined, () => KEY, {
      ...quiet,
      fetch: request,
    }).catch((error: unknown) => error);
    expect(failure, JSON.stringify(expected)).toBeInstanceOf(AppError);
    expect(checkDescription(failure), JSON.stringify(expected)).toMatchObject({
      stage: 'embedding',
      ...expected,
    });
    expect(calls.filter((path) => path === 'embeddings').length, JSON.stringify(expected)).toBe(
      requests,
    );
  }
});

test('search: a failed rerank returns unreranked results and says so', async () => {
  const root = await prepared({ 'a.md': '# Deploy\nMerge, then tag.', 'b.md': '# Other\nText.' });
  const { calls, request } = provider({ rerank: reply(502) });
  const result = await search(root, config, 'merge', undefined, () => KEY, {
    ...quiet,
    fetch: request,
  });
  expect(calls.filter((path) => path === 'rerank')).toHaveLength(2);
  expect(result).toMatchObject({
    found: true,
    confidence: 'unrated',
    judge: { status: 'not_run' },
    degraded: [
      {
        stage: 'rerank',
        effect: 'unreranked',
        code: 'PROVIDER_UNAVAILABLE',
        retryable: true,
      },
    ],
  });
  expect(result.results.map((item) => item.score)).toEqual([1, 0.5]);
  expect(JSON.stringify(result)).not.toContain(BODY);
  // Without a failure there is no `degraded` key at all.
  const healthy = await search(root, config, 'merge', undefined, () => KEY, {
    ...quiet,
    fetch: provider().request,
  });
  expect(JSON.stringify(healthy)).not.toContain('degraded');
  expect(healthy.found).toBe(true);
  // A failure a retry cannot fix fails the search: degrading would hide it
  // behind unreranked results on every search.
  for (const [code, expected] of [
    [401, 'API_KEY_REJECTED'],
    [402, 'CREDITS_EXHAUSTED'],
    [404, 'MODEL_UNAVAILABLE'],
    [400, 'RERANK_FAILED'],
  ] as const)
    await expect(
      search(root, config, 'merge', undefined, () => KEY, {
        ...quiet,
        fetch: provider({ rerank: reply(code) }).request,
      }),
    ).rejects.toMatchObject({ code: expected, details: { stage: 'rerank' } });
  // The rerank's share of the deadline ran out: a search timeout, not the provider's.
  const late = await search(root, config, 'merge', undefined, () => KEY, {
    ...quiet,
    fetch: provider().request,
    reranking: async () => {
      throw new AppError('SEARCH_TIMEOUT');
    },
  });
  expect(late).toMatchObject({
    found: true,
    degraded: [{ stage: 'rerank', code: 'SEARCH_TIMEOUT', reason: 'deadline', retryable: true }],
  });
});

test('search: a failed judge abstains and is listed as degraded', async () => {
  const root = await prepared();
  const always = { minimumLift: 10, openLift: 10, strongLift: 10, confidentScore: 2 };
  const result = await search(root, config, 'merge', undefined, () => KEY, {
    ...quiet,
    abstention: always,
    fetch: provider().request,
    judging: async () => {
      throw new AppError('RATE_LIMITED', {
        stage: 'judge',
        reason: 'rate_limit',
        retryAfterSeconds: 4,
      });
    },
  });
  expect(result).toMatchObject({
    found: false,
    reason: 'no_relevant_passages',
    judge: { status: 'failed', reason: 'rate_limit', code: 'RATE_LIMITED' },
    degraded: [{ stage: 'judge', effect: 'abstained', code: 'RATE_LIMITED', retryAfterSeconds: 4 }],
  });
});

test('a degraded rejected key names its source, so the action points at the right fix', async () => {
  const root = await prepared();
  const always = { minimumLift: 10, openLift: 10, strongLift: 10, confidentScore: 2 };
  for (const [source, fix] of [
    ['environment', 'OPENROUTER_API_KEY is set'],
    ['saved', 'init --reset-credentials'],
  ] as const) {
    const result = await search(root, config, 'merge', undefined, () => KEY, {
      ...quiet,
      abstention: always,
      fetch: provider().request,
      keySource: () => source,
      judging: async () => {
        throw new AppError('API_KEY_REJECTED', { stage: 'judge', reason: 'unauthorized' });
      },
    });
    expect(result).toMatchObject({
      judge: { status: 'failed', code: 'API_KEY_REJECTED' },
      degraded: [{ stage: 'judge', code: 'API_KEY_REJECTED', keySource: source }],
    });
    expect(result.degraded![0]!.action).toContain(fix);
  }
});

test('Retry-After: digits or an IMF-fixdate only, capped at an hour', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const cases: [string | null, number | undefined][] = [
    ['3', 3000],
    [' 7 ', 7000],
    ['0', 0],
    ['Thu, 01 Jan 2026 00:00:04 GMT', 4000],
    ['Wed, 31 Dec 2025 23:59:00 GMT', 0],
    ['1.5', undefined],
    ['-5', undefined],
    ['Thursday, 01-Jan-26 00:00:04 GMT', undefined],
    ['2026-01-01T00:00:04Z', undefined],
    ['soon', undefined],
    ['', undefined],
    [null, undefined],
    ['99999999999999999999', MAX_RETRY_AFTER_MS],
    ['Fri, 01 Jan 2027 00:00:00 GMT', MAX_RETRY_AFTER_MS],
  ];
  for (const [header, ms] of cases) {
    expect(retryAfterMs(header, now), String(header)).toBe(ms);
    expect(retryAfterSeconds(header, now), String(header)).toBe(
      ms === undefined ? undefined : Math.ceil(ms / 1000),
    );
  }
  // prepare's backoff agrees: an unparseable header leaves the default.
  expect(retryDelay('1.5', 1, now)).toBe(2000);
  expect(retryDelay('-5', 0, now)).toBe(1000);
  expect(retryDelay('99999999999999999999', 0, now)).toBe(MAX_RETRY_AFTER_MS);
});

test('prepare: classified failures, Retry-After, timeouts and an unknown model', async () => {
  const run = async (route: Route) => {
    let calls = 0;
    const waits: number[] = [];
    const error = await embed(
      ['a'],
      'qwen/no-such-model',
      KEY,
      undefined,
      provider({
        embeddings: (body) => {
          calls++;
          return route(body);
        },
      }).request,
      async (ms) => void waits.push(ms),
    ).catch((failure: unknown) => failure);
    return { error: checkDescription(error), calls, waits };
  };
  // 429 retries with the server's wait; the last answer is reported with it.
  expect(await run(reply(429, { 'Retry-After': '3' }))).toMatchObject({
    error: { code: 'RATE_LIMITED', retryAfterSeconds: 3 },
    calls: 4,
    waits: [3000, 3000, 4000],
  });
  // A wait longer than prepare's budget is not slept; it is reported.
  expect(await run(reply(429, { 'Retry-After': '600' }))).toMatchObject({
    error: { code: 'RATE_LIMITED', retryAfterSeconds: 600 },
    calls: 1,
  });
  expect(await run(thrown('TimeoutError', 'TimeoutError'))).toMatchObject({
    error: { code: 'PROVIDER_TIMEOUT', retryable: true },
    calls: 4,
  });
  expect(await run(thrown('ECONNREFUSED'))).toMatchObject({
    error: { code: 'NETWORK_UNAVAILABLE', reason: 'connection' },
    calls: 4,
  });
  expect(await run(thrown('CERT_HAS_EXPIRED'))).toMatchObject({
    error: { code: 'TLS_FAILED' },
    calls: 1,
  });
  // OpenRouter answers an unknown model with 400; prepare reads the reply to
  // tell it from a bad input, and does not split batches to isolate it.
  expect(
    await run(() =>
      Response.json(
        { error: { code: 400, message: 'qwen/no-such-model is not a valid model ID' } },
        { status: 400 },
      ),
    ),
  ).toMatchObject({
    error: { code: 'MODEL_UNAVAILABLE', model: 'qwen/no-such-model', retryable: false },
    calls: 1,
  });
});

test('prepare: an unknown model fails at once instead of isolating every input', async () => {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  for (const name of ['a', 'b', 'c', 'd'])
    writeFileSync(join(root, `.agent/knowledge/${name}.md`), name);
  let calls = 0;
  const { request } = provider({
    embeddings: () => {
      calls++;
      return Response.json(
        { error: { code: 400, message: 'No endpoints found for x' } },
        { status: 400 },
      );
    },
  });
  await expect(
    prepare(root, config, undefined, () => KEY, undefined, { fetch: request }),
  ).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  expect(calls).toBe(1);
  // A moderated model flagging one input skips that document, as a 400 would.
  const flagged = provider({
    embeddings: (body) =>
      (body.input as string[]).some((input) => input.endsWith('b'))
        ? Response.json(
            {
              error: { code: 403, message: BODY, metadata: { reasons: ['x'], flagged_input: 'b' } },
            },
            { status: 403 },
          )
        : Response.json({
            data: (body.input as string[]).map((_, index) => ({ index, embedding: [1, 0] })),
          }),
  });
  const result = await prepare(root, config, undefined, () => KEY, undefined, {
    fetch: flagged.request,
  });
  expect(result.skippedDocuments).toEqual([
    { source: '.agent/knowledge/b.md', reason: 'provider_rejected' },
  ]);
});

test('corrupt or truncated vector files are ignored and named; prepare repairs them', async () => {
  const root = await prepared();
  const store = join(root, '.agent/memory-vectors');
  const relative = (readdirSync(store, { recursive: true }) as string[]).find((path) =>
    path.endsWith('.f32'),
  )!;
  const file = join(store, relative);
  const shown = '.agent/memory-vectors/' + relative;
  const original = readFileSync(file);
  const searched = () =>
    search(root, config, 'merge', undefined, () => KEY, {
      ...quiet,
      fetch: provider().request,
      autoEmbedCapUsd: 0,
    });
  const flipped = Buffer.from(original);
  flipped[0]! ^= 1;
  for (const damage of [
    () => writeFileSync(file, flipped),
    () => truncateSync(file, original.length - 4),
  ]) {
    damage();
    // The damaged file is not used: its passage is searched by BM25 only.
    const result = await searched();
    expect(result).toMatchObject({
      found: true,
      stale: true,
      confidence: 'unrated',
      index: { vectors: 0, unembedded: 1, invalid: [shown] },
    });
  }
  expect(await status(root, config)).toMatchObject({
    stale: true,
    index: { vectors: 0, unembedded: 1, invalid: [shown] },
  });
  const repaired = await prepare(
    root,
    config,
    async (inputs) => inputs.map(() => [1, 0]),
    () => KEY,
  );
  // The vector is written again under the name of its bytes, which replaces the
  // damaged file of the same name.
  expect(repaired).toMatchObject({ embeddedVectors: 1, written: 1, removed: 0 });
  expect(await status(root, config)).toMatchObject({
    stale: false,
    index: { vectors: 1, unembedded: 0, invalid: [] },
  });
  expect(readFileSync(file)).toEqual(original);
});

test('a store folder that is not a folder, or vectors of two lengths, fail with the paths', async () => {
  const root = await prepared();
  const store = join(root, '.agent/memory-vectors');
  const relative = (readdirSync(store, { recursive: true }) as string[]).find((path) =>
    path.endsWith('.f32'),
  )!;
  const searchError = () =>
    search(root, config, 'merge', undefined, () => KEY, {
      ...quiet,
      fetch: provider().request,
    }).then(
      () => {
        throw new Error('expected a failure');
      },
      (error: unknown) => checkDescription(error),
    );
  // Two valid files of one key whose lengths differ (the model fixes no length).
  const key = relative.split('/').at(-1)!.slice(0, 64);
  const bytes = Buffer.from(new Float32Array([1, 0, 0]).buffer);
  const vh8 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex').slice(0, 8);
  const other = relative.replace(/[^/]+$/, `${key}.${vh8}.f32`);
  writeFileSync(join(store, other), bytes);
  const mismatch = await searchError();
  expect(mismatch).toMatchObject({ code: 'INDEX_INVALID', reason: 'dimension_mismatch' });
  expect(mismatch.files!.map((file) => file.path).sort()).toEqual(
    ['.agent/memory-vectors/' + relative, '.agent/memory-vectors/' + other].sort(),
  );
  expect(mismatch.action).toContain('iglo.memory prepare');
  // prepare cannot tell which is right: it fails the same way and deletes nothing.
  await expect(
    prepare(
      root,
      config,
      async (inputs) => inputs.map(() => [1, 0]),
      () => KEY,
    ),
  ).rejects.toMatchObject({ code: 'INDEX_INVALID' });
  rmSync(join(store, other));
  // A bucket folder replaced by a file.
  const bucket = relative.split('/').slice(0, -1).join('/');
  rmSync(join(store, bucket), { recursive: true });
  writeFileSync(join(store, bucket), '');
  expect(await searchError()).toMatchObject({
    code: 'INDEX_INVALID',
    reason: 'not_directory',
    files: [{ path: '.agent/memory-vectors/' + bucket, reason: 'not_directory' }],
  });
  const text = JSON.stringify(await searchError());
  expect(text).not.toContain(root);
});

test('a held lock is INDEX_BUSY and retryable; a dead holder leaves no lock', async () => {
  const root = await prepared();
  let release!: () => void;
  const holding = withIndexLock(root, () => new Promise<void>((done) => (release = done)));
  const busy = await withIndexLock(root, () => {}, 50).catch((error: unknown) => error);
  expect(checkDescription(busy)).toMatchObject({
    code: 'INDEX_BUSY',
    retryable: true,
    retryAfterSeconds: 5,
  });
  release();
  await holding;
  // The OS releases a lock with its process (test/lock.test.ts kills a holder).
  const child = Bun.spawn(
    [
      process.execPath,
      `--tsconfig-override=${resolve('tsconfig.json')}`,
      '-e',
      `import {withIndexLock} from '@/src/lock'; await withIndexLock(${JSON.stringify(root)}, async () => { console.log('LOCKED'); await Bun.sleep(60000); });`,
    ],
    { stdout: 'pipe', stderr: 'ignore' },
  );
  const reader = child.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('LOCKED');
  reader.releaseLock();
  child.kill('SIGKILL');
  await child.exited;
  expect(await withIndexLock(root, () => 'acquired', 1000)).toBe('acquired');
});

test('status reports what prepare would add and where the key comes from', async () => {
  const root = await prepared({ 'a.md': '# A\nOne.', 'b.md': '# B\nTwo.' });
  const home = fixture();
  let environment: string | undefined;
  const check = () => status(root, config, () => credentialStatus(home, environment));
  const fresh = await check();
  expect(fresh).toMatchObject({
    responseVersion: 3,
    layout: 'v1',
    documents: 2,
    stale: false,
    index: { vectors: 2, unembedded: 0, autoEmbedded: 0, skipped: 0, invalid: [] },
    skippedDocuments: [],
  });
  expect(fresh).not.toHaveProperty('preparedAt');
  expect(fresh.credentials).toEqual({ source: 'missing' });
  writeFileSync(join(root, '.agent/knowledge/a.md'), '# A\nChanged.');
  writeFileSync(join(root, '.agent/knowledge/c.md'), '# C\nNew.');
  rmSync(join(root, '.agent/knowledge/b.md'));
  // The changed and the new note lack vectors; the removed one is simply gone.
  expect(await check()).toMatchObject({
    documents: 2,
    stale: true,
    index: { vectors: 0, unembedded: 2 },
  });
  await prepare(
    root,
    config,
    async (inputs) => inputs.map(() => [1, 0]),
    () => KEY,
  );
  expect((await check()).stale).toBe(false);
  // CRLF line endings alone do not make a note stale.
  writeFileSync(join(root, '.agent/knowledge/a.md'), '# A\r\nChanged.');
  expect((await check()).stale).toBe(false);
  // Unreadable notes fail status, naming them as prepare would.
  mkdirSync(join(root, '.agent/knowledge/sub'));
  writeFileSync(join(root, '.agent/knowledge/sub/bad.md'), Buffer.from([0xff, 0xfe]));
  expect(checkDescription(await check().catch((error: unknown) => error))).toEqual(
    expect.objectContaining({
      code: 'SOURCE_INVALID',
      reason: 'invalid_utf8',
      files: [{ path: '.agent/knowledge/sub/bad.md', reason: 'invalid_utf8' }],
      fileCount: 1,
      action: 'Re-save each listed file as UTF-8. Then run iglo.memory prepare.',
    }),
  );
  rmSync(join(root, '.agent/knowledge/sub'), { recursive: true });
  environment = KEY;
  expect((await check()).credentials).toEqual({ source: 'environment' });
  environment = undefined;
  const legacy = join(home, '.config/iglo.mem');
  mkdirSync(legacy, { recursive: true, mode: 0o700 });
  writeFileSync(join(legacy, 'credentials.json'), JSON.stringify({ openrouter: { apiKey: KEY } }), {
    mode: 0o600,
  });
  expect((await check()).credentials).toEqual({ source: 'legacy' });
  writeFileSync(join(legacy, 'credentials.json'), JSON.stringify({ openrouter: { apiKey: ' ' } }));
  const invalid = await check();
  expect(invalid.credentials).toEqual({
    source: 'invalid',
    code: 'CREDENTIALS_INVALID',
    location: 'legacy',
  });
  expect(JSON.stringify(invalid)).not.toContain(KEY);
});

test('the CLI names which key was rejected and never prints it', async () => {
  const root = await prepared();
  writeFileSync(join(root, '.agent/knowledge/b.md'), '# New\nNeeds embedding.');
  const home = fixture();
  const stub = join(home, 'stub.ts');
  writeFileSync(
    stub,
    `globalThis.fetch = Object.assign(async () => new Response(${JSON.stringify(BODY)}, { status: 401 }), { preconnect() {} });\n`,
  );
  const settings = join(home, 'trusted.toml');
  writeFileSync(settings, `preload = [${JSON.stringify(stub)}]\n`);
  const run = async (args: string[]) => {
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        '--no-install',
        `--config=${settings}`,
        resolve('src/cli.ts'),
        ...args,
      ],
      {
        cwd: root,
        env: { ...process.env, HOME: home, OPENROUTER_API_KEY: KEY, IGLO_MEMORY_CACHE: 'off' },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stdout + stderr).not.toContain(KEY);
    expect(stdout + stderr).not.toContain(BODY);
    return { value: JSON.parse(stdout), exit };
  };
  for (const command of [['prepare'], ['search', 'merge']]) {
    const { value, exit } = await run(command);
    expect(exit).toBe(1);
    expect(value.error).toMatchObject({
      code: 'API_KEY_REJECTED',
      keySource: 'environment',
      retryable: false,
    });
    expect(value.error.action).toContain('OPENROUTER_API_KEY');
  }
});

test('the errors reference and the agent skill list every code', async () => {
  const reference = await Bun.file('docs/how-it-works.md').text();
  const errors = reference.slice(
    reference.indexOf('## Errors'),
    reference.indexOf('## What providers receive'),
  );
  const skill = await Bun.file('docs/agent-skill/iglo-memory/SKILL.md').text();
  for (const code of ERROR_CODES) {
    expect(errors, code).toContain('`' + code + '`');
    expect(skill, code).toContain('`' + code + '`');
  }
  // And the other way: no code in the docs that src/errors.ts lacks.
  // Environment variable names are the only other upper-case identifiers.
  const variable = /^(OPENROUTER|IGLO_MEMORY|HTTPS|NODE)_/;
  for (const text of [errors, skill])
    for (const [, name] of text.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`/g))
      if (!variable.test(name!)) expect(ERROR_CODES as string[], name).toContain(name!);
});
