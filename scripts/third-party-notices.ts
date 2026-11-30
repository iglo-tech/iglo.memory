import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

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

// `bun build --compile` embeds the Bun runtime that scripts/build.sh pins (bun@1.4.2).
// Update these pins, digests and sizes together with that version.
// Commit from `git ls-remote https://github.com/oven-sh/bun refs/tags/bun-v1.4.2`.
export const bun = {
  version: '1.4.2',
  tag: 'bun-v1.4.2',
  commit: '744846f844374847c902b5e7fd59b4342a51ef99',
  // WEBKIT_VERSION in scripts/build/deps/webkit.ts at the commit above; checked below.
  webkit: '2e2aa2290fac856d6f451ceacb58f7f5b44dd057',
} as const;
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
    'b9caf52728691b4057e371232c221a132883198be2f3d2ddf92c90404c984b1a',
    5613,
  ),
  licensePage: bunFile(
    'docs/project/license.mdx',
    '1fac2ad9eac5ba9e1e0ef0d2893108e7d7a17fae5afac60f4bb0bd403087f3ec',
    10827,
  ),
  webkitPin: bunFile(
    'scripts/build/deps/webkit.ts',
    '21d397951be3ac93def2fea1756c4815e9ace068a6a01a8530c1f0c65ac4b343',
    21353,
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

const hash = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

// Build-time only. Verified copies are cached by digest so later builds work offline.
export async function ensurePinnedText(
  directory: string,
  pinned: PinnedFile,
  fetchFile: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  const destination = join(directory, pinned.sha256),
    cached = Bun.file(destination);
  if ((await cached.exists()) && cached.size === pinned.bytes) {
    const bytes = await cached.bytes();
    if (hash(bytes) === pinned.sha256)
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  const response = await fetchFile(pinned.url, { signal: AbortSignal.timeout(60_000) });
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
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.${pinned.sha256}.${crypto.randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o644);
  try {
    await Bun.write(Bun.file(file.fd), bytes);
    await file.sync();
    await file.close();
    await rename(temporary, destination);
  } finally {
    await file.close();
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return text;
}

export function bunRuntimeNotice(texts: Record<keyof typeof bunSources, string>) {
  if (!texts.webkitPin.includes(`export const WEBKIT_VERSION = "${bun.webkit}";`))
    throw new Error(`Bun ${bun.version} does not pin WebKit ${bun.webkit}`);
  const tree = `https://github.com/oven-sh/bun/tree/${bun.commit}`,
    blob = `https://github.com/oven-sh/bun/blob/${bun.commit}`;
  return [
    `Bun runtime ${bun.version}

iglo.memory is a standalone executable produced by \`bun build --compile\`; it
embeds the Bun ${bun.version} runtime, including the libraries Bun links
statically. The texts below were fetched from oven-sh/bun at commit
${bun.commit} (tag ${bun.tag}) and from oven-sh/WebKit at commit
${bun.webkit}, and match SHA-256 digests pinned in
scripts/third-party-notices.ts of the iglo.memory repository.

Bun's repository states that Bun itself is MIT-licensed. At this commit it does
not contain a separate MIT license text with a copyright line; the MIT terms are
at https://opensource.org/license/mit.

Contents of this section:
  1. Bun LICENSE.md (license statement, linked libraries, polyfills)
  2. Bun license documentation page (docs/project/license.mdx)
  3. Source and relinking notice for the LGPL-licensed components
  4. GNU Library General Public License version 2 (JavaScriptCore COPYING.LIB)
  5. GNU Lesser General Public License version 2.1 (WebKit's copy; also tinycc)
  6. Apple BSD-style notice (WebKit LICENSE-APPLE)
  7. Apache License 2.0 (Bun's copy for uSockets and uWebSockets; the same
     license is listed above for simdutf, highway and the Tigerbeetle code)

For the other libraries listed in 1 and 2, Bun's repository does not include
their license texts. Their names, licenses and upstream URLs are listed in
those tables, and the exact revisions Bun ${bun.version} builds are pinned in
${tree}/scripts/build/deps
Their license texts are available in those upstream repositories at those
revisions; they are not reproduced in this file.`,
    `1. Bun LICENSE.md\n\n${texts.license}`,
    `2. Bun docs/project/license.mdx\n\n${texts.licensePage}`,
    `3. Source and relinking notice for the LGPL-licensed components

JavaScriptCore and WebKit (LGPL-2) and tinycc (LGPL-2.1) are statically linked
into the Bun runtime embedded in this executable.

- WebKit/JavaScriptCore source used by Bun ${bun.version}: oven-sh/WebKit commit
  ${bun.webkit}
  https://github.com/oven-sh/WebKit/tree/${bun.webkit}
  (WEBKIT_VERSION in ${blob}/scripts/build/deps/webkit.ts)
- tinycc source: the oven-sh/tinycc revision pinned in
  ${blob}/scripts/build/deps/tinycc.ts
- Bun ${bun.version} source: ${tree}
  Bun's own instructions for relinking Bun against a modified WebKit are in
  section 1.
- iglo.memory source: the iglo.memory repository at the release tag of this
  executable. \`sh scripts/build.sh\` rebuilds the executable with
  \`bun build --compile\`. To combine iglo.memory with a modified Bun runtime,
  build or obtain that Bun executable and use it in place of the
  \`npx --yes bun@${bun.version}\` commands in scripts/build.sh.`,
    `4. GNU Library General Public License version 2\n\n${texts.lgpl2}`,
    `5. GNU Lesser General Public License version 2.1\n\n${texts.lgpl21}`,
    `6. WebKit LICENSE-APPLE\n\n${texts.apple}`,
    `7. Apache License 2.0\n\n${texts.apache}`,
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
  const sections = [...(await tokenizerNotices()), bunRuntimeNotice(texts)];
  await Bun.write(join(root, 'dist/THIRD_PARTY_NOTICES.txt'), sections.join('\n\n---\n\n') + '\n');
}
