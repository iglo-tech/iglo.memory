import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { startPaidProxy, type PaidProxy } from '@/scripts/retrieval-eval/paid-proxy';
import { cleanup, fixture } from '@/test/helpers';

const proxies: PaidProxy[] = [];
afterEach(async () => {
  for (const proxy of proxies.splice(0)) await proxy.stop();
  cleanup();
});

/** Upstream stub: 400 for any request holding POISON, else one vector per input. */
function upstream() {
  const sent: string[][] = [];
  const request = async (_url: RequestInfo | URL, init?: RequestInit) => {
    const input = JSON.parse(String(init?.body)).input as string[];
    sent.push(input);
    if (input.some((text) => text.includes('POISON')))
      return Response.json({ error: { message: 'bad input' } }, { status: 400 });
    return Response.json({
      data: input.map((text, index) => ({ index, embedding: [text.length, 1, 2] })),
      usage: { cost: 0.00001 * input.length },
    });
  };
  return { sent, fetch: Object.assign(request, { preconnect: fetch.preconnect }) };
}

// A separate process that knows nothing about the proxy beyond its environment,
// like the stock baseline executable.
const CLIENT = `
const [url, body] = process.argv.slice(-2);
try {
  const response = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer k', 'Content-Type': 'application/json' }, body });
  process.stdout.write(JSON.stringify({ status: response.status, body: await response.text() }));
} catch (error) {
  process.stdout.write(JSON.stringify({ code: error.code, error: error.message }));
}`;
async function client(
  proxy: PaidProxy,
  inputs: string[],
  url = 'https://openrouter.ai/api/v1/embeddings',
) {
  const body = JSON.stringify({
    model: 'openai/text-embedding-3-small',
    input: inputs,
    encoding_format: 'float',
  });
  const run = Bun.spawn([process.execPath, '-e', CLIENT, url, body], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...proxy.env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout] = await Promise.all([new Response(run.stdout).text(), run.exited]);
  return JSON.parse(stdout) as { status?: number; body?: string; code?: string; error?: string };
}
async function start(cache: string, request: typeof fetch) {
  const directory = join(fixture(), 'proxy');
  mkdirSync(directory, { mode: 0o700 });
  const proxy = await startPaidProxy({ cacheDirectory: cache, directory, upstream: request });
  proxies.push(proxy);
  return { proxy, directory };
}

// The eval's TLS-intercepting proxy hands its test CA to the child via
// NODE_EXTRA_CA_CERTS; macOS release runners reject that CA. The eval runs on Linux.
const proxyTest = test.skipIf(process.platform === 'darwin');

proxyTest(
  'a stock client is answered through the cache and its bill is read from usage',
  async () => {
    const cache = join(fixture(), 'cache');
    const provider = upstream();
    const { proxy, directory } = await start(cache, provider.fetch);
    // The CA key is gone once the leaf is signed.
    expect(readdirSync(directory).toSorted()).toEqual(['ca.pem', 'leaf.key', 'leaf.pem']);
    const first = await client(proxy, ['alpha', 'beta']);
    expect(first.status).toBe(200);
    expect(proxy.attempts).toHaveLength(1);
    expect(proxy.attempts[0]).toMatchObject({ kind: 'embedding', status: 200, cost: 0.00002 });
    // A second proxy on the same cache: a new run, nothing paid.
    const second = await start(cache, provider.fetch);
    const replay = await client(second.proxy, ['beta', 'alpha']);
    expect(provider.sent).toEqual([['alpha', 'beta']]);
    expect(JSON.parse(replay.body!).data.map((d: { embedding: number[] }) => d.embedding)).toEqual([
      [4, 1, 2],
      [5, 1, 2],
    ]);
    expect(second.proxy.cache.stats.embedding).toMatchObject({ cached: 2, paid: 0, requests: 0 });
  },
  30_000,
);

proxyTest(
  'the proxy tunnels only to the provider',
  async () => {
    const provider = upstream();
    const { proxy } = await start(join(fixture(), 'cache'), provider.fetch);
    const elsewhere = await client(proxy, ['x'], 'https://example.com/api/v1/embeddings');
    // Bun 1.5 rejects fetch when CONNECT fails, before any HTTP response from the target.
    expect(elsewhere).toEqual({
      code: 'ERR_PROXY_TUNNEL',
      error: expect.stringContaining('403 Forbidden'),
    });
    // On the provider, only the metered paid endpoints pass.
    const unmetered = await client(proxy, ['x'], 'https://openrouter.ai/api/v1/auth/keys');
    expect(unmetered).toEqual({ status: 403, body: 'Not proxied' });
    expect(proxy.attempts).toHaveLength(0);
    expect(provider.sent).toEqual([]);
  },
  30_000,
);

proxyTest(
  'a rejected input is isolated, and the accepted ones are cached on the way',
  async () => {
    const provider = upstream();
    const { proxy } = await start(join(fixture(), 'cache'), provider.fetch);
    const failed = await client(proxy, ['a', 'b', 'POISON c', 'd']);
    expect(failed.status).toBe(400);
    expect([...proxy.rejected]).toEqual(['POISON c']);
    const sent = provider.sent.length;
    const retry = await client(proxy, ['a', 'b', 'd']);
    expect(retry.status).toBe(200);
    expect(provider.sent.length).toBe(sent);
  },
  30_000,
);
