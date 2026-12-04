import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureTokenizerAsset, retryAfterMs } from '@/scripts/tokenizer-assets';

const upstream = '{\n  "vocabulary": ["word", "😀"]\n}\n';
const compact = JSON.stringify(JSON.parse(upstream)) + '\n';
const hash = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex');
const asset = {
  name: 'tokenizer.json',
  upstreamHash: hash(upstream),
  compactHash: hash(compact),
  upstreamBytes: Buffer.byteLength(upstream),
  compactBytes: Buffer.byteLength(compact),
};
// Records the backoff instead of sleeping; the clock advances by each slept delay.
function fakeRetry() {
  let clock = 1_000_000;
  const sleeps: number[] = [],
    logs: string[] = [];
  return {
    sleeps,
    logs,
    retry: {
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
      random: () => 0.5,
      log: (message: string) => logs.push(message),
    },
  };
}
async function temporary(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'iglo-tokenizer-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('verified tokenizer cache needs no network and corrupt bytes trigger pinned replacement', async () => {
  await temporary(async (directory) => {
    const path = join(directory, asset.name);
    await Bun.write(path, compact);
    expect(
      await ensureTokenizerAsset(directory, asset, async () => {
        throw new Error('Network forbidden');
      }),
    ).toBe('cached');
    // Same-size corruption must still be detected by the compact digest.
    await Bun.write(path, compact.replace('word', 'fake'));
    expect(
      await ensureTokenizerAsset(directory, asset, async (url, init) => {
        expect(url).toBe(
          'https://huggingface.co/Qwen/Qwen3-Embedding-8B/resolve/1d8ad4ca9b3dd8059ad90a75d4983776a23d44af/tokenizer.json',
        );
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return new Response(upstream);
      }),
    ).toBe('downloaded');
    expect(await Bun.file(path).text()).toBe(compact);
    expect(await readdir(directory)).toEqual([asset.name]);
  });
});

test('wrong upstream or compact hashes never publish a tokenizer', async () => {
  await temporary(async (directory) => {
    await expect(
      ensureTokenizerAsset(
        directory,
        asset,
        async () => new Response(upstream.replace('word', 'fake')),
      ),
    ).rejects.toThrow('upstream hash/size mismatch');
    await expect(
      ensureTokenizerAsset(
        directory,
        { ...asset, compactHash: hash('wrong') },
        async () => new Response(upstream),
      ),
    ).rejects.toThrow('compact hash/size mismatch');
    expect(await readdir(directory)).toEqual([]);
  });
});

test('oversized, truncated, and interrupted downloads leave existing cache bytes intact', async () => {
  await temporary(async (directory) => {
    const path = join(directory, asset.name);
    await Bun.write(path, 'old corrupt cache');
    for (const fetcher of [
      async () => new Response(upstream + 'extra'),
      async () => new Response(upstream.slice(0, -3)),
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{'));
            },
            pull(controller) {
              controller.error(new Error('Connection interrupted'));
            },
          }),
        ),
      async () => new Response('unavailable', { status: 503 }),
    ]) {
      await expect(
        ensureTokenizerAsset(directory, asset, fetcher, fakeRetry().retry),
      ).rejects.toThrow();
      expect(await Bun.file(path).text()).toBe('old corrupt cache');
      expect(await readdir(directory)).toEqual([asset.name]);
    }
  });
});

test('429 and 5xx are retried with exponential backoff and jitter', async () => {
  await temporary(async (directory) => {
    const { sleeps, logs, retry } = fakeRetry(),
      statuses = [429, 502, 503];
    let calls = 0;
    expect(
      await ensureTokenizerAsset(
        directory,
        asset,
        async (_url, init) => {
          // Every attempt gets its own timeout signal.
          expect(init.signal).toBeInstanceOf(AbortSignal);
          const status = statuses[calls++];
          return status ? new Response('busy', { status }) : new Response(upstream);
        },
        retry,
      ),
    ).toBe('downloaded');
    expect(calls).toBe(4);
    // 1, 2, 4 s scaled by the 75 % jitter that random() = 0.5 gives.
    expect(sleeps).toEqual([750, 1500, 3000]);
    expect(logs[0]).toBe(
      'Tokenizer download of tokenizer.json: HTTP 429; retrying in 0.8 s (attempt 2/5)',
    );
    expect(await Bun.file(join(directory, asset.name)).text()).toBe(compact);
  });
});

test('Retry-After is honoured and capped at 60 s', async () => {
  await temporary(async (directory) => {
    const { sleeps, retry } = fakeRetry(),
      replies = [
        new Response('slow down', { status: 429, headers: { 'Retry-After': '7' } }),
        new Response('slow down', { status: 429, headers: { 'Retry-After': '3600' } }),
        new Response(upstream),
      ];
    expect(await ensureTokenizerAsset(directory, asset, async () => replies.shift()!, retry)).toBe(
      'downloaded',
    );
    expect(sleeps).toEqual([7000, 60_000]);
  });
  // A zero, past (the fake clock is at 1970-01-01T00:16:40Z) or unreadable Retry-After never
  // shortens the backoff.
  await temporary(async (directory) => {
    const { sleeps, retry } = fakeRetry(),
      replies = [
        new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }),
        new Response('slow down', {
          status: 503,
          headers: { 'Retry-After': 'Thu, 01 Jan 1970 00:00:00 GMT' },
        }),
        new Response('slow down', { status: 429, headers: { 'Retry-After': 'soon' } }),
        new Response(upstream),
      ];
    expect(await ensureTokenizerAsset(directory, asset, async () => replies.shift()!, retry)).toBe(
      'downloaded',
    );
    expect(sleeps).toEqual([750, 1500, 3000]);
  });
  const now = Date.parse('2026-12-04T12:00:00Z');
  expect(retryAfterMs('Fri, 04 Dec 2026 12:00:20 GMT', now)).toBe(20_000);
  expect(retryAfterMs('Fri, 04 Dec 2026 11:00:00 GMT', now)).toBe(0);
  expect(retryAfterMs('soon', now)).toBeUndefined();
  expect(retryAfterMs(null, now)).toBeUndefined();
});

test('network errors and timeouts are retried', async () => {
  await temporary(async (directory) => {
    const { sleeps, retry } = fakeRetry();
    let calls = 0;
    expect(
      await ensureTokenizerAsset(
        directory,
        asset,
        async () => {
          calls++;
          if (calls === 1) throw new TypeError('fetch failed');
          if (calls === 2) throw new DOMException('The operation timed out.', 'TimeoutError');
          return new Response(upstream);
        },
        retry,
      ),
    ).toBe('downloaded');
    expect(sleeps).toHaveLength(2);
  });
});

test('a body cut off mid-stream or ended early is retried and then succeeds', async () => {
  await temporary(async (directory) => {
    const { sleeps, logs, retry } = fakeRetry(),
      bytes = new TextEncoder().encode(upstream);
    let calls = 0;
    expect(
      await ensureTokenizerAsset(
        directory,
        asset,
        async () => {
          calls++;
          if (calls === 1)
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(bytes.slice(0, 5));
                },
                pull(controller) {
                  controller.error(new Error('Connection reset'));
                },
              }),
            );
          if (calls === 2) return new Response(upstream.slice(0, -3));
          return new Response(upstream);
        },
        retry,
      ),
    ).toBe('downloaded');
    expect(calls).toBe(3);
    expect(sleeps).toEqual([750, 1500]);
    expect(logs).toEqual([
      'Tokenizer download of tokenizer.json: Connection reset; retrying in 0.8 s (attempt 2/5)',
      `Tokenizer download of tokenizer.json: short body (${asset.upstreamBytes - 3} of ${asset.upstreamBytes} bytes); retrying in 1.5 s (attempt 3/5)`,
    ]);
    expect(await Bun.file(join(directory, asset.name)).text()).toBe(compact);
  });
});

test('404 and hash or size mismatches fail without a retry', async () => {
  await temporary(async (directory) => {
    for (const [reply, message] of [
      [
        () => new Response('missing', { status: 404 }),
        'Tokenizer download failed: tokenizer.json (404)',
      ],
      [() => new Response(upstream.replace('word', 'fake')), 'upstream hash/size mismatch'],
      [() => new Response(upstream + 'extra'), 'exceeds pinned size'],
    ] as const) {
      const { sleeps, retry } = fakeRetry();
      let calls = 0;
      await expect(
        ensureTokenizerAsset(
          directory,
          asset,
          async () => {
            calls++;
            return reply();
          },
          retry,
        ),
      ).rejects.toThrow(message);
      expect(calls).toBe(1);
      expect(sleeps).toEqual([]);
    }
    expect(await readdir(directory)).toEqual([]);
  });
});

test('gives up after the attempt limit or the time budget with a clear error', async () => {
  await temporary(async (directory) => {
    const { sleeps, retry } = fakeRetry();
    let calls = 0;
    await expect(
      ensureTokenizerAsset(
        directory,
        asset,
        async () => {
          calls++;
          return new Response('busy', { status: 429 });
        },
        retry,
      ),
    ).rejects.toThrow('Tokenizer download failed after 5 attempts: tokenizer.json (HTTP 429)');
    expect(calls).toBe(5);
    expect(sleeps).toEqual([750, 1500, 3000, 6000]);
    // A fourth 60 s Retry-After wait would pass the 180 s budget, so it is not taken.
    const budget = fakeRetry();
    calls = 0;
    await expect(
      ensureTokenizerAsset(
        directory,
        asset,
        async () => {
          calls++;
          return new Response('busy', { status: 503, headers: { 'Retry-After': '60' } });
        },
        budget.retry,
      ),
    ).rejects.toThrow('Tokenizer download failed after 4 attempts: tokenizer.json (HTTP 503)');
    expect(calls).toBe(4);
    expect(budget.sleeps).toEqual([60_000, 60_000, 60_000]);
    expect(await readdir(directory)).toEqual([]);
  });
});
