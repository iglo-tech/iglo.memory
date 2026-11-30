import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bun, bunRuntimeNotice, bunSources, ensurePinnedText } from '@/scripts/third-party-notices';

const text = 'Permission is hereby granted 😀\n';
const sha256 = new Bun.CryptoHasher('sha256').update(text).digest('hex');
const pinned = { url: 'https://example.test/LICENSE', sha256, bytes: Buffer.byteLength(text) };
async function temporary(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'iglo-notices-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('verified notice cache needs no network and corruption triggers pinned replacement', async () => {
  await temporary(async (directory) => {
    expect(
      await ensurePinnedText(directory, pinned, async (url, init) => {
        expect(url).toBe(pinned.url);
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return new Response(text);
      }),
    ).toBe(text);
    const offline = async () => {
      throw new Error('Network forbidden');
    };
    expect(await ensurePinnedText(directory, pinned, offline)).toBe(text);
    await Bun.write(join(directory, sha256), text.replace('hereby', 'HEREBY'));
    await expect(ensurePinnedText(directory, pinned, offline)).rejects.toThrow('Network forbidden');
    expect(await ensurePinnedText(directory, pinned, async () => new Response(text))).toBe(text);
    expect(await readdir(directory)).toEqual([sha256]);
  });
});

test('wrong, oversized, truncated or failed notice downloads are never cached', async () => {
  await temporary(async (directory) => {
    for (const body of [text.replace('hereby', 'HEREBY'), text + 'extra', text.slice(0, -3)])
      await expect(
        ensurePinnedText(directory, pinned, async () => new Response(body)),
      ).rejects.toThrow();
    await expect(
      ensurePinnedText(directory, pinned, async () => new Response('gone', { status: 404 })),
    ).rejects.toThrow('Notice download failed');
    expect(await readdir(directory)).toEqual([]);
  });
});

test('Bun runtime notice names the pinned sources and refuses a different WebKit pin', () => {
  const texts = Object.fromEntries(
    Object.keys(bunSources).map((key) => [key, `<${key}>`]),
  ) as Record<keyof typeof bunSources, string>;
  texts.webkitPin = `export const WEBKIT_VERSION = "${bun.webkit}";`;
  const notice = bunRuntimeNotice(texts);
  for (const expected of [
    `Bun runtime ${bun.version}`,
    bun.commit,
    `https://github.com/oven-sh/WebKit/tree/${bun.webkit}`,
    'scripts/build.sh',
    '<license>',
    '<licensePage>',
    '<lgpl2>',
    '<lgpl21>',
    '<apple>',
    '<apache>',
  ])
    expect(notice).toContain(expected);
  for (const source of Object.values(bunSources))
    expect(source.url).toMatch(new RegExp(`/(${bun.commit}|${bun.webkit})/`));
  texts.webkitPin = 'export const WEBKIT_VERSION = "0000";';
  expect(() => bunRuntimeNotice(texts)).toThrow('does not pin WebKit');
});
