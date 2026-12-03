// A local caching proxy for a stock executable whose code cannot change (the
// pinned native baseline). The child gets HTTPS_PROXY and NODE_EXTRA_CA_CERTS;
// the proxy accepts CONNECT only to openrouter.ai:443 and terminates TLS with
// a certificate from a short-lived local CA, whose key is deleted once the leaf
// is signed. Every request then goes through the product's paid-call cache, so
// the baseline shares the cache and its bill is read from response usage.
import { unlink } from 'node:fs/promises';
import { createServer, connect, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { check } from '@/scripts/retrieval-eval/corpus';
import { PaidCache, type Attempt } from '@/src/paid-cache';

/** The provider endpoints the cache meters; any other path is refused. */
const PAID_PATHS = new Set(['/api/v1/embeddings', '/api/v1/chat/completions', '/api/v1/rerank']);
export const PROXIED_HOST = 'openrouter.ai';
/** Statuses that mean the provider refused an input itself. */
const REJECTED = new Set([400, 413, 422]);

export type PaidProxy = {
  /** Environment for the child process. */
  env: Record<string, string>;
  cache: PaidCache;
  /** Every upstream attempt, in order, with its payload and billed cost. */
  attempts: Attempt[];
  /** Embedding inputs the provider rejected on their own (isolated by splitting). */
  rejected: Set<string>;
  stop(): Promise<void>;
};

async function openssl(directory: string, args: string[]) {
  const run = Bun.spawn(['openssl', ...args], { cwd: directory, stdout: 'pipe', stderr: 'pipe' });
  const [stderr, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
  check(code === 0, `openssl ${args[0]} failed: ${stderr.trim().split('\n').at(-1)}`);
}

/** A two-day CA and a leaf for openrouter.ai. Only the CA certificate and leaf remain. */
export async function proxyCertificates(directory: string) {
  const days = ['-days', '2'];
  await openssl(directory, [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
    ...days,
    '-subj',
    '/CN=iglo.memory evaluation proxy',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  await openssl(directory, [
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'leaf.key',
    '-out',
    'leaf.csr',
    '-subj',
    `/CN=${PROXIED_HOST}`,
  ]);
  await Bun.write(
    join(directory, 'leaf.cnf'),
    `subjectAltName=DNS:${PROXIED_HOST}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`,
  );
  await openssl(directory, [
    'x509',
    '-req',
    '-in',
    'leaf.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-out',
    'leaf.pem',
    ...days,
    '-extfile',
    'leaf.cnf',
  ]);
  // Nothing can sign another certificate with this CA after this point.
  for (const name of ['ca.key', 'leaf.csr', 'ca.srl', 'leaf.cnf'])
    await unlink(join(directory, name)).catch(() => {});
  return {
    ca: join(directory, 'ca.pem'),
    cert: join(directory, 'leaf.pem'),
    key: join(directory, 'leaf.key'),
  };
}

/**
 * Starts the proxy. `directory` must be private to this run (0700); it holds
 * the certificates. `cacheDirectory: null` meters without caching.
 */
export async function startPaidProxy(options: {
  cacheDirectory: string | null;
  directory: string;
  upstream?: typeof fetch;
}): Promise<PaidProxy> {
  const certificates = await proxyCertificates(options.directory);
  const cache = new PaidCache(options.cacheDirectory);
  const attempts: Attempt[] = [];
  const rejected = new Set<string>();
  const cached = cache.fetch(options.upstream ?? fetch, (attempt) => attempts.push(attempt));
  const forward = (path: string, authorization: string, body: string) =>
    cached(`https://${PROXIED_HOST}${path}`, {
      method: 'POST',
      headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      body,
    });
  // Split a rejected embeddings request until each rejected input stands alone.
  // Accepted halves are cached on the way, so the retry that follows is free.
  const isolate = async (path: string, authorization: string, body: Record<string, unknown>) => {
    const inputs = body.input;
    if (!Array.isArray(inputs)) return;
    if (inputs.length === 1) {
      if (typeof inputs[0] === 'string') rejected.add(inputs[0]);
      return;
    }
    const half = Math.ceil(inputs.length / 2);
    for (const part of [inputs.slice(0, half), inputs.slice(half)]) {
      const response = await forward(path, authorization, JSON.stringify({ ...body, input: part }));
      await response.body?.cancel();
      if (REJECTED.has(response.status))
        await isolate(path, authorization, { ...body, input: part });
    }
  };
  const tls = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: Bun.file(certificates.cert), key: Bun.file(certificates.key) },
    async fetch(request) {
      const path = new URL(request.url).pathname;
      // Only the metered paid endpoints: nothing passes unmetered.
      if (request.method !== 'POST' || !PAID_PATHS.has(path))
        return new Response('Not proxied', { status: 403 });
      const authorization = request.headers.get('Authorization') ?? '';
      const text = await request.text();
      let response: Response;
      try {
        response = await forward(path, authorization, text);
      } catch {
        return new Response('{"error":{"message":"upstream unavailable"}}', { status: 502 });
      }
      const bytes = await response.arrayBuffer();
      if (REJECTED.has(response.status) && path.endsWith('/embeddings'))
        try {
          await isolate(path, authorization, JSON.parse(text) as Record<string, unknown>);
        } catch {
          /* The client still gets the original rejection. */
        }
      return new Response(bytes, {
        status: response.status,
        headers: { 'Content-Type': response.headers.get('Content-Type') ?? 'application/json' },
      });
    },
  });
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => client.destroy());
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length > 8192) client.destroy();
        return;
      }
      client.off('data', onData);
      client.pause();
      const line = head.subarray(0, head.indexOf('\r\n')).toString('latin1');
      // No blind tunnels: anything that is not the provider is refused, so no
      // paid call can bypass the cache and the ledger.
      if (
        line !== `CONNECT ${PROXIED_HOST}:443 HTTP/1.1` &&
        line !== `CONNECT ${PROXIED_HOST}:443 HTTP/1.0`
      ) {
        client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const rest = head.subarray(end + 4);
      const inner = connect(tls.port!, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) inner.write(rest);
        client.pipe(inner);
        inner.pipe(client);
        client.resume();
      });
      sockets.add(inner);
      inner.on('close', () => {
        sockets.delete(inner);
        client.destroy();
      });
      inner.on('error', () => client.destroy());
      client.on('close', () => inner.destroy());
    };
    client.on('data', onData);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    env: {
      HTTPS_PROXY: `http://127.0.0.1:${port}`,
      https_proxy: `http://127.0.0.1:${port}`,
      NODE_EXTRA_CA_CERTS: certificates.ca,
      NO_PROXY: '',
      no_proxy: '',
    },
    cache,
    attempts,
    rejected,
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await tls.stop(true);
    },
  };
}
