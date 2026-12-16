import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { version } from '@/package.json';
import runtimeLicenses from '@/scripts/bun-runtime-licenses.json';

const root = resolve(dirname(import.meta.path), '..');
const archive = '005b7a2771c7f756ea652a45cb59e7bca8cc26e7';
const components = [
  [
    'Qwen tokenizer 1d8ad4ca9b3dd8059ad90a75d4983776a23d44af',
    'assets/tokenizers/qwen3-embedding/LICENSE',
  ],
  ['@huggingface/tokenizers 0.1.3', 'assets/tokenizers/LICENSE.tokenizers-js'],
  ['js-tiktoken 1.0.21', 'docs/evaluation/licenses/js-tiktoken-LICENSE.txt'],
  ['base64-js 1.5.1', 'docs/evaluation/licenses/base64-js-LICENSE.txt'],
];

// `bun build --compile --aot` embeds the Bun runtime that scripts/build.sh pins (bun@1.4.5-canary.20261215.1).
// Update these pins, digests and sizes together with that version, then regenerate
// scripts/bun-runtime-licenses.json with scripts/bun-runtime-licenses.ts.
// Commit from `npm view bun@1.4.5-canary.20261215.1 gitHead`.
export const bun = {
  version: '1.5.0-canary.1',
  tag: 'bun@1.4.5-canary.20261215.1',
  commit: '835db4a3fcb81f76d89aacc6e519953a22c5e296',
  // WEBKIT_VERSION in scripts/build/deps/webkit.ts at the commit above; checked below.
  webkit: '6b9bb889bd65b790a1c2b4ca0bad8f9f58797d92',
} as const;
export const repository = 'https://github.com/iglo-tech/iglo.memory';
// The copyright holder named in LICENSE; makes the written source offer below.
export const copyrightHolder = 'Bartek Igielski';
export type PinnedFile = { url: string; sha256: string; bytes: number };
const bunFile = (path: string, sha256: string, bytes: number): PinnedFile => ({
  url: `https://raw.githubusercontent.com/oven-sh/bun/${bun.commit}/${path}`,
  sha256,
  bytes,
});
const webkitFile = (path: string, sha256: string, bytes: number): PinnedFile => ({
  url: `https://raw.githubusercontent.com/oven-sh/WebKit/${bun.webkit}/${path}`,
  sha256,
  bytes,
});
export const bunSources = {
  license: bunFile(
    'LICENSE.md',
    '16f24303cf09bbea532339982d76693e126fc8baa86238279419fa86926eb1ff',
    17205,
  ),
  licensePage: bunFile(
    'docs/project/license.mdx',
    'c47a1ae067ed7d39c9b51a607c29a0e148093986b6d378eb4f8ec0ae8fee8b41',
    12787,
  ),
  webkitPin: bunFile(
    'scripts/build/deps/webkit.ts',
    '179c55e71c2d307e0c947c605e4acb4241e8ceb006ab294fd489416117342d6e',
    93863,
  ),
  apache: bunFile(
    'packages/bun-usockets/LICENSE',
    'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4',
    11357,
  ),
  lgpl2: webkitFile(
    'Source/JavaScriptCore/COPYING.LIB',
    '5094ecb9c9dcd0eadc34f3c11511d9b5535063032bc150164ecd1a5d5a445547',
    25584,
  ),
  lgpl21: webkitFile(
    'Source/WebCore/LICENSE-LGPL-2.1',
    'f2b3bd09663381deb99721109d22b47af1213bb43007a8b56a06c6375c8050ce',
    26536,
  ),
  apple: webkitFile(
    'Source/WebCore/LICENSE-APPLE',
    '0b5d3a7cc325942567373b0ecd757d07c132e0ebd7c97bfc63f7e1a76094edb4',
    1313,
  ),
} as const;
const bunSections: Record<keyof typeof bunSources, string> = {
  license: 'section 1',
  licensePage: 'section 2',
  webkitPin: '',
  lgpl2: 'section 4',
  lgpl21: 'section 5',
  apple: 'section 6',
  apache: 'section 7',
};

// A license file of a component Bun links. With `url` it is fetched directly;
// otherwise it is the member `path` of the component's pinned `archive`.
// `lines` (1-based, inclusive) selects the license comment of a source file.
export type LicenseFile = {
  path: string;
  sha256: string;
  bytes: number;
  url?: string;
  lines?: [number, number];
};
export type LicensedComponent = {
  id: string;
  name: string;
  version: string;
  license: string;
  source: string;
  note?: string;
  // Set when Bun records no revision and iglo.memory chose the pinned one.
  pinnedBy?: 'iglo.memory';
  archive?: PinnedFile;
  files: LicenseFile[];
};
export type RuntimeLicenses = {
  bun: { version: string; commit: string; webkit: string };
  components: LicensedComponent[];
};
export const linked = runtimeLicenses as RuntimeLicenses;

type FetchFile = (url: string, init: RequestInit) => Promise<Response>;
const hash = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
const utf8 = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

// A Git symlink fetched as a raw file is its target path, not a license text.
export function isPathStub(bytes: Uint8Array) {
  return bytes.byteLength < 128 && /^\.{0,2}\/?[\w./-]+\s*$/.test(new TextDecoder().decode(bytes));
}

// Attempts and the first back-off delay for transient download failures.
export const retry = { attempts: 3, delayMs: 1_000 };

async function readCached(directory: string, sha256: string, bytes: number) {
  const cached = Bun.file(join(directory, sha256));
  if (!(await cached.exists()) || cached.size !== bytes) return undefined;
  const content = await cached.bytes();
  return hash(content) === sha256 ? content : undefined;
}

async function writeCached(directory: string, sha256: string, bytes: Uint8Array) {
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.${sha256}.${crypto.randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o644);
  try {
    await Bun.write(Bun.file(file.fd), bytes);
    await file.sync();
    await file.close();
    await rename(temporary, join(directory, sha256));
  } finally {
    await file.close();
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

// Downloads exactly the pinned bytes, or throws. Never caches. Network errors, 429 and 5xx
// responses are retried with back-off; anything else fails at once.
export async function downloadPinned(pinned: PinnedFile, fetchFile: FetchFile = fetch) {
  let response: Response | undefined;
  for (let attempt = 1; ; attempt++) {
    let transient: unknown;
    try {
      response = await fetchFile(pinned.url, { signal: AbortSignal.timeout(60_000) });
      if (response.status !== 429 && response.status < 500) break;
      transient = new Error(`Notice download failed: ${pinned.url} (${response.status})`);
    } catch (error) {
      transient = error;
    }
    if (attempt >= retry.attempts) throw transient;
    await Bun.sleep(retry.delayMs * 2 ** (attempt - 1));
  }
  if (!response.ok || !response.body)
    throw new Error(`Notice download failed: ${pinned.url} (${response.status})`);
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > pinned.bytes) throw new Error(`Notice exceeds pinned size: ${pinned.url}`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (size !== pinned.bytes || hash(bytes) !== pinned.sha256)
    throw new Error(`Notice hash/size mismatch: ${pinned.url}`);
  if (isPathStub(bytes)) throw new Error(`Notice is a symlink target, not a text: ${pinned.url}`);
  return bytes;
}

// Build-time only. Verified copies are cached by digest so later builds work offline.
export async function ensurePinnedText(
  directory: string,
  pinned: PinnedFile,
  fetchFile: FetchFile = fetch,
) {
  const cached = await readCached(directory, pinned.sha256, pinned.bytes);
  if (cached) return utf8(cached);
  const bytes = await downloadPinned(pinned, fetchFile);
  const text = utf8(bytes);
  await writeCached(directory, pinned.sha256, bytes);
  return text;
}

// Regular files of a gzipped tar archive (ustar, GNU long names and pax paths).
export function tarFiles(gzipped: Uint8Array<ArrayBuffer>) {
  const tar = Bun.gunzipSync(gzipped),
    files = new Map<string, Uint8Array>(),
    decoder = new TextDecoder();
  const field = (offset: number, length: number) =>
    decoder.decode(tar.subarray(offset, offset + length)).replace(/\0[\s\S]*$/, '');
  let offset = 0,
    nextName: string | undefined;
  while (offset + 512 <= tar.length && tar.subarray(offset, offset + 512).some((byte) => byte)) {
    const size = Number.parseInt(field(offset + 124, 12).trim() || '0', 8),
      type = field(offset + 156, 1) || '0',
      prefix = field(offset + 345, 155),
      body = tar.subarray(offset + 512, offset + 512 + size);
    if (!Number.isSafeInteger(size) || body.length !== size) throw new Error('Corrupt tar archive');
    const name = nextName ?? (prefix ? `${prefix}/` : '') + field(offset, 100);
    nextName = undefined;
    if (type === 'x') nextName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(decoder.decode(body))?.[1];
    else if (type === 'L') nextName = decoder.decode(body).replace(/\0[\s\S]*$/, '');
    else if (type === '0' || type === '7') files.set(name, body);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

// The verified license texts of one component, from the cache when possible.
export async function componentTexts(
  directory: string,
  component: LicensedComponent,
  fetchFile: FetchFile = fetch,
) {
  const texts = new Map<LicenseFile, string>();
  let members: Map<string, Uint8Array> | undefined;
  for (const file of component.files) {
    let bytes: Uint8Array | undefined = await readCached(directory, file.sha256, file.bytes);
    const cached = Boolean(bytes);
    if (!bytes && file.url) bytes = await downloadPinned({ ...file, url: file.url }, fetchFile);
    else if (!bytes) {
      if (!component.archive) throw new Error(`${component.name}: no source for ${file.path}`);
      members ??= tarFiles(await downloadPinned(component.archive, fetchFile));
      bytes = members.get(file.path);
      if (!bytes || bytes.byteLength !== file.bytes || hash(bytes) !== file.sha256)
        throw new Error(`Notice hash/size mismatch: ${component.archive.url} ${file.path}`);
    }
    if (isPathStub(bytes)) throw new Error(`${component.name}: ${file.path} is a symlink target`);
    const text = utf8(bytes);
    if (!cached) await writeCached(directory, file.sha256, bytes);
    texts.set(
      file,
      file.lines
        ? text
            .split('\n')
            .slice(file.lines[0] - 1, file.lines[1])
            .join('\n')
        : text,
    );
  }
  return texts;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>) {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function linkedLibrariesNotice(
  texts: Record<keyof typeof bunSources, string>,
  libraries: { component: LicensedComponent; texts: Map<LicenseFile, string> }[],
) {
  // Identical texts are printed once; later copies point back to the first.
  const seen = new Map<string, string>();
  for (const key of Object.keys(bunSources) as (keyof typeof bunSources)[])
    if (bunSections[key]) seen.set(hash(new TextEncoder().encode(texts[key])), bunSections[key]);
  const sections = [
    `8. Libraries linked into the Bun runtime

Each entry names the component, the exact revision Bun ${bun.version} builds, its
license and where its source is, followed by the license files at that revision.
Revisions come from Bun's build configuration (scripts/build/deps), Cargo.lock,
src/node-fallbacks/bun.lock and the WebKit build Bun pins, unless the entry says
otherwise. Identical license texts are printed once.

Not reproduced here:
- SQLite (Linux runtime only) is in the public domain and has no license text.
- libuv and Tigerbeetle's Windows I/O code are used only by Windows builds of Bun.
- macOS builds use the operating system's ICU and C++ runtime libraries.
- The Linux runtime links libstdc++ and libgcc statically; the GCC Runtime
  Library Exception does not require a notice for that.
- Per-file copyright headers. Source files in WebKit, Bun and the Rust standard
  library name further copyright holders in their headers, under the licenses
  printed here (for example WebKit's BSD-2-Clause files by contributors other
  than Apple). Those headers are in the sources named above and are not
  collected here.`,
  ];
  libraries.forEach(({ component, texts: files }, index) => {
    const label = `8.${index + 1}`,
      parts = [
        `${label} ${component.name} ${component.version}
License: ${component.license}
Source: ${component.source}${component.note ? `\nNote: ${component.note}` : ''}${
          component.pinnedBy
            ? `\nPinned by: ${component.pinnedBy}; Bun records no revision for this text.`
            : ''
        }`,
      ];
    for (const [file, text] of files) {
      const heading = file.lines
          ? `${file.path} (lines ${file.lines[0]}-${file.lines[1]})`
          : file.path,
        key = hash(new TextEncoder().encode(text)),
        first = seen.get(key);
      if (first) parts.push(`--- ${heading}: same text as ${first} ---`);
      else {
        seen.set(key, `${label} ${heading}`);
        parts.push(`--- ${heading} ---\n\n${text.trimEnd()}`);
      }
    }
    sections.push(parts.join('\n\n'));
  });
  return sections.join('\n\n---\n\n');
}

export function bunRuntimeNotice(
  texts: Record<keyof typeof bunSources, string>,
  libraries: { component: LicensedComponent; texts: Map<LicenseFile, string> }[] = [],
) {
  if (!texts.webkitPin.includes(`export const WEBKIT_VERSION = "${bun.webkit}";`))
    throw new Error(`Bun ${bun.version} does not pin WebKit ${bun.webkit}`);
  if (linked.bun.commit !== bun.commit || linked.bun.webkit !== bun.webkit)
    throw new Error('scripts/bun-runtime-licenses.json is for a different Bun; regenerate it');
  const tinyccEntry = linked.components.find((component) => component.id === 'tinycc');
  const tinyccCommit = /\/tree\/([0-9a-f]{40})$/.exec(tinyccEntry?.source ?? '')?.[1];
  if (!tinyccEntry || !tinyccCommit)
    throw new Error('scripts/bun-runtime-licenses.json has no pinned TinyCC entry');
  const tinycc = { ...tinyccEntry, commit: tinyccCommit };
  const tree = `https://github.com/oven-sh/bun/tree/${bun.commit}`,
    blob = `https://github.com/oven-sh/bun/blob/${bun.commit}`;
  return [
    `Bun runtime ${bun.version}+${bun.commit.slice(0, 9)}

iglo.memory is a standalone executable produced by \`bun build --compile --aot\`; it
embeds the Bun ${bun.version} runtime, including the libraries Bun links
statically. The texts below were fetched from oven-sh/bun at commit
${bun.commit} (npm package ${bun.tag}), from oven-sh/WebKit at commit
${bun.webkit}, and from the pinned sources named in section 8. Each matches a
SHA-256 digest pinned in scripts/third-party-notices.ts or
scripts/bun-runtime-licenses.json of the iglo.memory repository.

Bun's repository states that Bun itself is MIT-licensed. At this commit it does
not contain a separate MIT license text with a copyright line; the MIT terms are
at https://opensource.org/license/mit.

Contents of this section:
  1. Bun LICENSE.md (license statement, linked libraries, polyfills)
  2. Bun license documentation page (docs/project/license.mdx)
  3. LGPL source offer and relinking instructions
  4. GNU Library General Public License version 2 (JavaScriptCore COPYING.LIB)
  5. GNU Lesser General Public License version 2.1 (WebKit's copy; also TinyCC)
  6. Apple BSD-style notice (WebKit LICENSE-APPLE)
  7. Apache License 2.0 (Bun's copy for uSockets and uWebSockets)
  8. Libraries linked into the Bun runtime, with their license texts`,
    `1. Bun LICENSE.md\n\n${texts.license}`,
    `2. Bun docs/project/license.mdx\n\n${texts.licensePage}`,
    `3. LGPL source offer and relinking instructions

The Bun runtime in this executable statically links JavaScriptCore, WTF and
bmalloc from WebKit (LGPL-2; some files LGPL-2.1 or BSD) and TinyCC
(LGPL-2.1). You may modify these libraries, relink this executable with your
modified versions, and reverse engineer the executable to debug such
modifications. These are the exact sources:

- WebKit/JavaScriptCore used by Bun ${bun.version}: oven-sh/WebKit commit
  ${bun.webkit}
  https://github.com/oven-sh/WebKit/tree/${bun.webkit}
  (WEBKIT_VERSION in ${blob}/scripts/build/deps/webkit.ts)
- TinyCC: ${tinycc.version}
  ${tinycc.source}
  (TINYCC_COMMIT in ${blob}/scripts/build/deps/tinycc.ts)
- Bun ${bun.version}: ${tree}
- iglo.memory: the complete source of this executable is the iglo.memory
  repository at tag v${version}, under the MIT License:
  ${repository}/tree/v${version}
  Every release page also links "Source code" archives of that tag. The
  repository contains the lockfile and the build scripts.

To relink:
  1. Build Bun ${bun.version} from the source above with your modified library.
     Section 1 gives Bun's steps for a modified WebKit. For TinyCC, Bun's build
     script takes a local checkout:
       bun scripts/build.ts --profile=release --local-deps=tinycc=<dir>
     (see scripts/build/deps/README.md in the Bun source).
  2. In an iglo.memory checkout at tag v${version}, run
       IGLO_MEMORY_BUN=/path/to/your/bun sh scripts/build.sh
     \`bun build --compile --aot\` embeds the Bun executable that runs it, so
     dist/iglo.memory then contains your modified runtime.

Written offer (LGPL-2 section 6(b), LGPL-2.1 section 6(c)): ${copyrightHolder},
the copyright holder of iglo.memory, will give anyone who asks, for at least
three years after we last distribute this release, the complete corresponding
source of:
  - oven-sh/WebKit at ${bun.webkit}
  - oven-sh/tinycc at ${tinycc.commit}
  - oven-sh/bun at ${bun.commit}
  - iglo.memory at tag v${version}, with its locked npm dependencies
for no more than the cost of performing the distribution. Ask by opening an
issue at ${repository}/issues.`,
    `4. GNU Library General Public License version 2\n\n${texts.lgpl2}`,
    `5. GNU Lesser General Public License version 2.1\n\n${texts.lgpl21}`,
    `6. WebKit LICENSE-APPLE\n\n${texts.apple}`,
    `7. Apache License 2.0\n\n${texts.apache}`,
    linkedLibrariesNotice(texts, libraries),
  ].join('\n\n---\n\n');
}

async function tokenizerNotices() {
  const sections = [
    'Third-party tokenizer notices\n\nQwen JSON is compacted without changing parsed data; the Voyage counting profile uses a different postprocessor.',
  ];
  for (const [name, path] of components) {
    const child = Bun.spawn(['git', 'show', `${archive}:${path}`], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [text, error, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exit !== 0 || !text.trim())
      throw new Error(
        `Cannot restore ${name} notice. Fetch pinned repository history (${archive}). ${error.trim()}`,
      );
    sections.push(`${name}\n\n${text}`);
  }
  return sections;
}

if (import.meta.main) {
  const cache = join(root, '.cache/third-party-notices');
  const texts = {} as Record<keyof typeof bunSources, string>;
  for (const key of Object.keys(bunSources) as (keyof typeof bunSources)[])
    texts[key] = await ensurePinnedText(cache, bunSources[key]);
  const libraries = await mapLimit(linked.components, 8, async (component) => ({
    component,
    texts: await componentTexts(cache, component),
  }));
  const sections = [...(await tokenizerNotices()), bunRuntimeNotice(texts, libraries)];
  await Bun.write(join(root, 'dist/THIRD_PARTY_NOTICES.txt'), sections.join('\n\n---\n\n') + '\n');
}
