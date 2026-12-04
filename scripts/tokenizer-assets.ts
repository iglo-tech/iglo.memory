import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const revision = '1d8ad4ca9b3dd8059ad90a75d4983776a23d44af';
export const tokenizerAssets = [
  {
    name: 'tokenizer.json',
    upstreamHash: '83cdf8c3a34f68862319cb1810ee7b1e2c0a44e0864ae930194ddb76bb7feb8d',
    compactHash: '662967645e3e0c65b1ce2109ed8fa6c758dbd468bcd0661c66fcce212e17a795',
    upstreamBytes: 11422947,
    compactBytes: 5362989,
  },
  {
    name: 'tokenizer_config.json',
    upstreamHash: '2f58f4bbd7bbce15d683f525954ef3a92cd82f5e06415a9c513859bf8ab72436',
    compactHash: '7f5d7c2892962c40495871da2b893f899b69a10d0322abc71e59c19cd0c62deb',
    upstreamBytes: 7256,
    compactBytes: 5826,
  },
] as const;
type Asset = {
  name: string;
  upstreamHash: string;
  compactHash: string;
  upstreamBytes: number;
  compactBytes: number;
};
const hash = (bytes: string | Uint8Array) =>
  new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

// Hugging Face answers bursts with 429 and has the odd 5xx, dropped connection or short
// body. Those are retried with bounded backoff; anything else (404, an oversized body, a
// hash mismatch) fails at once.
export type DownloadRetry = {
  attempts?: number;
  budgetMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  random?: () => number;
  log?: (message: string) => void;
};
const maxRetryAfterMs = 60_000,
  maxBackoffMs = 30_000;
class TransientDownloadError extends Error {
  retryAfterMs?: number;
  constructor(cause: unknown, retryAfterMs?: number) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.retryAfterMs = retryAfterMs;
  }
}
// Retry-After is either delta-seconds or an HTTP date.
export function retryAfterMs(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(Number(trimmed) * 1000, maxRetryAfterMs);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.min(Math.max(date - now, 0), maxRetryAfterMs);
}

async function downloadOnce(
  url: string,
  asset: Asset,
  fetchAsset: (url: string, init: RequestInit) => Promise<Response>,
  now: () => number,
) {
  let response: Response;
  try {
    response = await fetchAsset(url, { signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new TransientDownloadError(error);
  }
  if (response.status === 429 || response.status >= 500) {
    await response.body?.cancel().catch(() => undefined);
    throw new TransientDownloadError(
      `HTTP ${response.status}`,
      retryAfterMs(response.headers.get('retry-after'), now()),
    );
  }
  if (!response.ok || !response.body)
    throw new Error(`Tokenizer download failed: ${asset.name} (${response.status})`);
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      // A dropped connection or the per-attempt timeout mid-body.
      const { value, done } = await reader.read().catch((error: unknown) => {
        throw new TransientDownloadError(error);
      });
      if (done) break;
      size += value.byteLength;
      if (size > asset.upstreamBytes)
        throw new Error(`Tokenizer download exceeds pinned size: ${asset.name}`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  // A body that ends cleanly but early is a cut connection, not a wrong file.
  if (size < asset.upstreamBytes)
    throw new TransientDownloadError(`short body (${size} of ${asset.upstreamBytes} bytes)`);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function download(
  url: string,
  asset: Asset,
  fetchAsset: (url: string, init: RequestInit) => Promise<Response>,
  {
    attempts = 5,
    budgetMs = 180_000,
    sleep = Bun.sleep,
    now = Date.now,
    random = Math.random,
    log = (message) => console.error(message),
  }: DownloadRetry,
) {
  const started = now();
  for (let attempt = 1; ; attempt++) {
    try {
      return await downloadOnce(url, asset, fetchAsset, now);
    } catch (error) {
      if (!(error instanceof TransientDownloadError)) throw error;
      // Exponential backoff 1, 2, 4, 8 s, scaled by 50-100 % jitter. A longer Retry-After
      // wins; a zero, past or unreadable one never shortens the backoff.
      const backoff = Math.round(
          Math.min(1000 * 2 ** (attempt - 1), maxBackoffMs) * (0.5 + random() / 2),
        ),
        delay = Math.max(backoff, error.retryAfterMs ?? 0);
      if (attempt >= attempts || now() - started + delay > budgetMs)
        throw new Error(
          `Tokenizer download failed after ${attempt} attempt${attempt === 1 ? '' : 's'}: ${asset.name} (${error.message})`,
        );
      log(
        `Tokenizer download of ${asset.name}: ${error.message}; retrying in ${(delay / 1000).toFixed(1)} s (attempt ${attempt + 1}/${attempts})`,
      );
      await sleep(delay);
    }
  }
}

// Build-time only. The executable continues to import these generated files statically.
export async function ensureTokenizerAsset(
  directory: string,
  asset: Asset,
  fetchAsset: (url: string, init: RequestInit) => Promise<Response> = fetch,
  retry: DownloadRetry = {},
) {
  const destination = join(directory, asset.name),
    cached = Bun.file(destination);
  if (
    (await cached.exists()) &&
    cached.size === asset.compactBytes &&
    hash(await cached.bytes()) === asset.compactHash
  )
    return 'cached';
  const bytes = await download(
    `https://huggingface.co/Qwen/Qwen3-Embedding-8B/resolve/${revision}/${asset.name}`,
    asset,
    fetchAsset,
    retry,
  );
  const size = bytes.byteLength;
  if (size !== asset.upstreamBytes || hash(bytes) !== asset.upstreamHash)
    throw new Error(`Tokenizer upstream hash/size mismatch: ${asset.name}`);
  const compact =
    JSON.stringify(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))) + '\n';
  if (Buffer.byteLength(compact) !== asset.compactBytes || hash(compact) !== asset.compactHash)
    throw new Error(`Tokenizer compact hash/size mismatch: ${asset.name}`);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.${asset.name}.${crypto.randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o644);
  try {
    await Bun.write(Bun.file(file.fd), compact);
    await file.sync();
    await file.close();
    await rename(temporary, destination);
  } finally {
    await file.close();
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return 'downloaded';
}
if (import.meta.main) {
  const directory = resolve(dirname(import.meta.path), '../assets/tokenizers/qwen3-embedding');
  for (const asset of tokenizerAssets)
    console.log(`${asset.name}: ${await ensureTokenizerAsset(directory, asset)}`);
}
