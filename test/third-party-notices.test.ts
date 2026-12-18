import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bun,
  bunRuntimeNotice,
  bunSources,
  componentTexts,
  copyrightHolder,
  downloadPinned,
  ensurePinnedText,
  isPathStub,
  linked,
  linkedLibrariesNotice,
  retry,
  tarFiles,
  type LicensedComponent,
} from '@/scripts/third-party-notices';

const text = 'Permission is hereby granted 😀\n';
retry.delayMs = 0;
const digest = (value: string | Uint8Array) =>
  new Bun.CryptoHasher('sha256').update(value).digest('hex');
const sha256 = digest(text);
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
  texts.webkitPin = `export const WEBKIT_VERSION = "autobuild-${bun.webkit}";`;
  const notice = bunRuntimeNotice(texts);
  for (const expected of [
    `Bun runtime ${bun.version}`,
    bun.commit,
    `https://github.com/oven-sh/WebKit/tree/${bun.webkit}`,
    'IGLO_MEMORY_BUN=/path/to/your/bun sh scripts/build.sh',
    'https://github.com/oven-sh/tinycc/tree/',
    'https://github.com/iglo-tech/iglo.memory',
    'Written offer (LGPL-2 section 6(b), LGPL-2.1 section 6(c))',
    `${copyrightHolder},\nthe copyright holder of iglo.memory`,
    'three years after we last distribute this release',
    `oven-sh/bun at ${bun.commit}`,
    `oven-sh/WebKit at ${bun.webkit}`,
    'with its locked npm dependencies',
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

// A gzipped ustar archive with one GNU long-name entry and one pax path entry.
function tarball(entries: { name: string; body: string; type?: string }[]) {
  const blocks: Uint8Array[] = [];
  const header = (name: string, size: number, type: string) => {
    const block = new Uint8Array(512),
      put = (offset: number, value: string) => block.set(new TextEncoder().encode(value), offset);
    put(0, name.slice(0, 99));
    put(124, size.toString(8).padStart(11, '0'));
    put(156, type);
    put(257, 'ustar\u000000');
    return block;
  };
  const pad = (bytes: Uint8Array) => {
    const padded = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
    padded.set(bytes);
    return padded;
  };
  for (const { name, body, type = '0' } of entries) {
    const content = new TextEncoder().encode(body);
    if (name.length > 99) {
      const long = new TextEncoder().encode(`${name}\u0000`);
      blocks.push(header('././@LongLink', long.length, 'L'), pad(long));
    }
    blocks.push(header(name, content.length, type), pad(content));
  }
  blocks.push(new Uint8Array(1024));
  const tar = new Uint8Array(blocks.reduce((size, block) => size + block.length, 0));
  let offset = 0;
  for (const block of blocks) {
    tar.set(block, offset);
    offset += block.length;
  }
  return Bun.gzipSync(tar);
}

test('tar reader returns regular files, long names and pax paths', () => {
  const long = `pkg-1.0.0/${'d/'.repeat(60)}LICENSE`;
  const pax = 'pkg-1.0.0/LICENSES/MIT.txt';
  const files = tarFiles(
    tarball([
      { name: 'pkg-1.0.0/', body: '', type: '5' },
      { name: 'pkg-1.0.0/LICENSE', body: text },
      { name: long, body: 'long' },
      {
        name: 'PaxHeader',
        body: `${(` path=${pax}\n`.length + 2).toString()} path=${pax}\n`,
        type: 'x',
      },
      { name: 'truncated-name', body: 'pax' },
    ]),
  );
  expect([...files.keys()]).toEqual(['pkg-1.0.0/LICENSE', long, pax]);
  expect(new TextDecoder().decode(files.get('pkg-1.0.0/LICENSE'))).toBe(text);
  expect(new TextDecoder().decode(files.get(pax))).toBe('pax');
});

test('archive license files are verified, excerpted, cached and then read offline', async () => {
  const source = '/*\n * MIT License header\n */\nint main(void) { return 0; }\n';
  const archive = tarball([
    { name: 'pkg-1.0.0/LICENSE', body: text },
    { name: 'pkg-1.0.0/main.c', body: source },
  ]);
  const component: LicensedComponent = {
    id: 'pkg',
    name: 'pkg',
    version: '1.0.0',
    license: 'MIT',
    source: 'https://example.test/pkg',
    archive: {
      url: 'https://example.test/pkg.tgz',
      sha256: digest(archive),
      bytes: archive.length,
    },
    files: [
      { path: 'pkg-1.0.0/LICENSE', sha256, bytes: Buffer.byteLength(text) },
      {
        path: 'pkg-1.0.0/main.c',
        sha256: digest(source),
        bytes: Buffer.byteLength(source),
        lines: [1, 3],
      },
    ],
  };
  await temporary(async (directory) => {
    let downloads = 0;
    const texts = await componentTexts(directory, component, async (url) => {
      expect(url).toBe('https://example.test/pkg.tgz');
      downloads++;
      return new Response(archive);
    });
    expect(downloads).toBe(1);
    expect([...texts.values()]).toEqual([text, '/*\n * MIT License header\n */']);
    const offline = async (): Promise<Response> => {
      throw new Error('Network forbidden');
    };
    expect([...(await componentTexts(directory, component, offline)).values()]).toHaveLength(2);
    const changed = { ...component, files: [{ ...component.files[0]!, sha256: digest('other') }] };
    await expect(
      componentTexts(directory, changed, async () => new Response(archive)),
    ).rejects.toThrow('hash/size mismatch');
  });
});

test('identical license texts are printed once', () => {
  const texts = Object.fromEntries(
    Object.keys(bunSources).map((key) => [key, `<${key}>`]),
  ) as Record<keyof typeof bunSources, string>;
  const component = (id: string): LicensedComponent => ({
    id,
    name: id,
    version: '1',
    license: 'MIT',
    source: `https://example.test/${id}`,
    files: [{ path: 'LICENSE', sha256: '', bytes: 0 }],
  });
  const a = component('a'),
    b = component('b'),
    c = component('c');
  const notice = linkedLibrariesNotice(texts, [
    { component: a, texts: new Map([[a.files[0]!, 'MIT text']]) },
    { component: b, texts: new Map([[b.files[0]!, 'MIT text']]) },
    { component: c, texts: new Map([[c.files[0]!, '<apache>']]) },
  ]);
  expect(notice.split('MIT text')).toHaveLength(2);
  expect(notice).toContain('--- LICENSE: same text as 8.1 LICENSE ---');
  expect(notice).toContain('--- LICENSE: same text as section 7 ---');
});

test('runtime license manifest pins every file to an immutable source', () => {
  expect(linked.bun).toEqual({ version: bun.version, commit: bun.commit, webkit: bun.webkit });
  const ids = new Set<string>();
  for (const component of linked.components) {
    expect(ids.has(component.id)).toBe(false);
    ids.add(component.id);
    expect(component.files.length).toBeGreaterThan(0);
    if (component.archive) {
      expect(component.archive.url).toMatch(
        /^https:\/\/(static\.crates\.io|registry\.npmjs\.org)\//,
      );
      expect(component.archive.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    for (const file of component.files) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(file.bytes).toBeGreaterThan(0);
      if (file.url)
        expect(file.url).toMatch(
          /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\//,
        );
      else expect(component.archive).toBeDefined();
    }
  }
  for (const id of [
    'webkit',
    'icu',
    'tinycc',
    'boringssl',
    'zlib-ng',
    'zstd',
    'rust-std',
    'nodejs',
  ])
    expect(ids.has(id)).toBe(true);
});

test('the written offer names the copyright holder in LICENSE', async () => {
  expect(await Bun.file('LICENSE').text()).toContain(`Copyright (c) 2026 ${copyrightHolder}`);
});

test('symlink targets fetched as raw files are recognized, short license texts are not', () => {
  const encode = (value: string) => new TextEncoder().encode(value);
  for (const stub of ['../LICENSE', 'LICENSE-MIT\n', './docs/COPYING', '/usr/share/LICENSE'])
    expect(isPathStub(encode(stub))).toBe(true);
  for (const genuine of ['MIT OR Apache-2.0', 'Public domain.\n', 'x'.repeat(200)])
    expect(isPathStub(encode(genuine))).toBe(false);
});

// Reviewed license files shorter than 128 bytes. A new short file fails this test until its
// text is checked and added here, so a symlink stub cannot slip into the manifest.
const shortTexts: Record<string, string> = {
  'crate:typenum@1.20.0 typenum-1.20.0/LICENSE': 'MIT OR Apache-2.0',
  'crate:byteorder@1.5.0 byteorder-1.5.0/COPYING':
    'This project is dual-licensed under the Unlicense and MIT licenses.\n\nYou may use this code under the terms of either license.\n',
  'crate:memchr@2.8.0 memchr-2.8.0/COPYING':
    'This project is dual-licensed under the Unlicense and MIT licenses.\n\nYou may use this code under the terms of either license.\n',
};

test('no manifest entry is a symlink stub', () => {
  const short = linked.components.flatMap((component) =>
    component.files
      .filter((file) => file.bytes < 128)
      .map((file) => ({ key: `${component.id} ${file.path}`, file })),
  );
  expect(short.map(({ key }) => key).sort()).toEqual(Object.keys(shortTexts).sort());
  for (const { key, file } of short) {
    const known = shortTexts[key] as string;
    expect(digest(known)).toBe(file.sha256);
    expect(isPathStub(new TextEncoder().encode(known))).toBe(false);
  }
  const icu = linked.components.find((component) => component.id === 'icu');
  expect(icu?.files.map((file) => [file.path, file.bytes, file.sha256])).toEqual([
    ['LICENSE', 27718, 'e09827667e0bb3c808b2a463548ba814a5e6249b67353234d70c8dfc2bcc417d'],
  ]);
});

test('transient download failures are retried; other failures are not', async () => {
  const statuses = [503, 429, 200];
  let calls = 0;
  const flaky = async () => {
    calls++;
    const status = statuses.shift() ?? 200;
    return status === 200 ? new Response(text) : new Response('busy', { status });
  };
  expect(new TextDecoder().decode(await downloadPinned(pinned, flaky))).toBe(text);
  expect(calls).toBe(3);
  calls = 0;
  await expect(
    downloadPinned(pinned, async () => {
      calls++;
      return new Response('gone', { status: 404 });
    }),
  ).rejects.toThrow('(404)');
  expect(calls).toBe(1);
  calls = 0;
  await expect(
    downloadPinned(pinned, async () => {
      calls++;
      throw new Error('offline');
    }),
  ).rejects.toThrow('offline');
  expect(calls).toBe(retry.attempts);
});

test('pins chosen by iglo.memory are marked', () => {
  expect(
    linked.components
      .filter((component) => component.pinnedBy === 'iglo.memory')
      .map((component) => component.id)
      .sort(),
  ).toEqual([
    'brotli',
    'c-ares',
    'crate:selectors@0.33.0',
    'esbuild',
    'libarchive',
    'libbase64',
    'libdeflate',
    'libjpeg-turbo',
    'libspng',
    'libwebp',
    'ls-hpack',
    'mimalloc',
    'picohttpparser',
    'uucode',
    'zlib-ng',
    'zstd',
  ]);
});
