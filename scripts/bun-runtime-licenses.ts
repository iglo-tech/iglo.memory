// Maintainer tool, not part of the build. Regenerates scripts/bun-runtime-licenses.json,
// the pinned license files of everything the Bun runtime in scripts/third-party-notices.ts
// links, after a Bun version change:
//
//   bun scripts/bun-runtime-licenses.ts WORK_DIR
//
// Needs git, cargo, an authenticated gh CLI and network access. WORK_DIR receives a
// shallow Bun checkout; nothing else is written outside the JSON file.
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  bun,
  isPathStub,
  tarFiles,
  type LicensedComponent,
  type LicenseFile,
  type RuntimeLicenses,
} from '@/scripts/third-party-notices';

const root = resolve(dirname(import.meta.path), '..');
const output = join(root, 'scripts/bun-runtime-licenses.json');
const targets = [
  'x86_64-unknown-linux-gnu',
  'aarch64-unknown-linux-gnu',
  'x86_64-apple-darwin',
  'aarch64-apple-darwin',
];
const licenseName =
  /^(licen[cs]e|copying|copyright|notice|unlicense|patents|relicensing)([-._][^/]*)?$/i;
// Root license files, or a REUSE-style LICENSES/ directory.
const isLicense = (path: string) => licenseName.test(path) || /^LICENSES\/[^/]+$/.test(path);
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

async function run(command: string[], cwd: string) {
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [out, error, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw new Error(`${command.join(' ')} failed: ${error.trim()}`);
  return out;
}

async function get(url: string) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
    if (response.status === 404 || attempt === 3) throw new Error(`${url}: ${response.status}`);
    await Bun.sleep(2_000 * attempt);
  }
}

// Every license file passes through here: UTF-8, and not a symlink fetched as its target path.
function utf8(bytes: Uint8Array, where: string) {
  if (isPathStub(bytes)) throw new Error(`${where} is a symlink target, not a license text`);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${where} is not UTF-8`);
  }
}

// Lines 1..n up to the end of the first block comment: the license header of a source file.
function leadingComment(text: string): [number, number] {
  const end = text.split('\n').findIndex((line) => line.includes('*/'));
  if (end < 0) throw new Error('no leading comment');
  return [1, end + 1];
}

async function rawFile(repo: string, commit: string, path: string, header = false) {
  const url = `https://raw.githubusercontent.com/${repo}/${commit}/${path}`,
    bytes = await get(url),
    text = utf8(bytes, url);
  const file: LicenseFile = { path, url, sha256: sha256(bytes), bytes: bytes.byteLength };
  if (header) file.lines = leadingComment(text);
  return file;
}

async function rootLicenses(repo: string, commit: string, directory = '') {
  const tree = await run(
    [
      'gh',
      'api',
      `repos/${repo}/contents/${directory}?ref=${commit}`,
      '--jq',
      '.[] | [.type, .name] | @tsv',
    ],
    root,
  );
  return tree
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([type, name]) => type === 'file' && licenseName.test(name ?? ''))
    .map(([, name]) => (directory ? `${directory}/${name}` : (name as string)))
    .sort();
}

async function resolveRef(repo: string, ref: string) {
  if (/^[0-9a-f]{40}$/.test(ref)) return ref;
  const lines = (
    await run(['git', 'ls-remote', `https://github.com/${repo}`, ref, `${ref}^{}`], root)
  )
    .trim()
    .split('\n')
    .map((line) => line.split('\t'));
  const commit = (lines.find(([, name]) => name?.endsWith('^{}')) ?? lines[0])?.[0];
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${repo}: cannot resolve ${ref}`);
  return commit;
}

// Some pins name an annotated tag object; raw files resolve only by its commit.
async function peel(repo: string, sha: string) {
  const child = Bun.spawn(['gh', 'api', `repos/${repo}/git/tags/${sha}`, '--jq', '.object.sha'], {
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const [out, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return exit === 0 && /^[0-9a-f]{40}$/.test(out.trim()) ? out.trim() : sha;
}

type GitHubSpec = {
  id: string;
  name: string;
  repo: string;
  ref: string;
  license: string;
  version?: string;
  note?: string;
  pinnedBy?: 'iglo.memory';
  // Explicit files replace the root license files; `header` takes the leading comment.
  paths?: (string | { path: string; header: true })[];
  extra?: (string | { path: string; header: true })[];
};

async function github(spec: GitHubSpec): Promise<LicensedComponent> {
  const resolved = await resolveRef(spec.repo, spec.ref),
    commit = await peel(spec.repo, resolved);
  const pinned =
    resolved !== commit
      ? ` (pinned by Bun as tag object ${resolved})`
      : /^[0-9a-f]{40}$/.test(spec.ref)
        ? ''
        : ` (${spec.ref.replace(/^refs\/tags\//, 'tag ')})`;
  const wanted = [
    ...(spec.paths ?? (await rootLicenses(spec.repo, commit))),
    ...(spec.extra ?? []),
  ];
  if (wanted.length === 0) throw new Error(`${spec.repo}@${commit}: no license file`);
  const files = [];
  for (const entry of wanted)
    files.push(
      typeof entry === 'string'
        ? await rawFile(spec.repo, commit, entry)
        : await rawFile(spec.repo, commit, entry.path, entry.header),
    );
  return {
    id: spec.id,
    name: spec.name,
    version: spec.version ?? `${spec.repo} commit ${commit}${pinned}`,
    license: spec.license,
    source: `https://github.com/${spec.repo}/tree/${commit}`,
    ...(spec.note ? { note: spec.note } : {}),
    ...(spec.pinnedBy ? { pinnedBy: spec.pinnedBy } : {}),
    files,
  };
}

async function checkout(directory: string, repo: string, commit: string) {
  if (existsSync(join(directory, '.git'))) {
    if ((await run(['git', 'rev-parse', 'HEAD'], directory)).trim() === commit) return;
    throw new Error(`${directory} is not at ${commit}; remove it`);
  }
  await Bun.write(join(directory, '.keep'), '');
  await run(['git', 'init', '-q', '.'], directory);
  await run(
    ['git', 'fetch', '-q', '--depth', '1', `https://github.com/${repo}`, commit],
    directory,
  );
  await run(['git', 'checkout', '-q', 'FETCH_HEAD'], directory);
}

const work = process.argv[2];
if (!work) throw new Error('usage: bun scripts/bun-runtime-licenses.ts WORK_DIR');
const source = join(resolve(work), 'bun');
await checkout(source, 'oven-sh/bun', bun.commit);
const read = (path: string) => Bun.file(join(source, path)).text();
const depPin = async (file: string) => {
  const text = await read(`scripts/build/deps/${file}.ts`);
  const repo = /repo: "([^"]+)"/.exec(text)?.[1],
    commit = /const \w+_COMMIT = "([^"]+)"/.exec(text)?.[1];
  if (!repo || !commit) throw new Error(`no pin in scripts/build/deps/${file}.ts`);
  return { repo, ref: commit };
};

const webkitPin = await read('scripts/build/deps/webkit.ts');
if (!webkitPin.includes(`export const WEBKIT_VERSION = "autobuild-${bun.webkit}";`))
  throw new Error(`Bun ${bun.version} does not pin WebKit ${bun.webkit}`);
const components: LicensedComponent[] = [];

// WebKit: the license files of the JSCOnly build (JavaScriptCore, WTF, bmalloc). COPYING.LIB,
// LICENSE-LGPL-2.1 and LICENSE-APPLE are sections 4-6 of the notice already.
components.push(
  await github({
    id: 'webkit',
    name: 'WebKit (JavaScriptCore, WTF, bmalloc) bundled code',
    repo: 'oven-sh/WebKit',
    ref: bun.webkit,
    license: 'LGPL-2.0 AND BSD-2-Clause AND others listed per file',
    note: 'License files of code bundled in JavaScriptCore, WTF and bmalloc (disassemblers, Temporal, dtoa, fast_float, simdutf, zmij, SIMDe, libc++ and LLVM excerpts, ICU headers, mimalloc).',
    paths: [
      'Source/JavaScriptCore/disassembler/ARM64/LICENSE-binja.txt',
      'Source/JavaScriptCore/disassembler/zydis/LICENSE-zycore.txt',
      'Source/JavaScriptCore/disassembler/zydis/LICENSE-zydis.txt',
      'Source/JavaScriptCore/runtime/temporal/core/LICENSE-icu4x.txt',
      'Source/JavaScriptCore/runtime/temporal/core/LICENSE-temporal_rs.txt',
      'Source/WTF/LICENSE-LLVM.txt',
      'Source/WTF/LICENSE-zmij.txt',
      'Source/WTF/LICENSE-libc++.txt',
      'Source/WTF/LICENSE-simde.txt',
      'Source/WTF/icu/LICENSE',
      'Source/WTF/wtf/dtoa/COPYING',
      'Source/WTF/wtf/dtoa/LICENSE',
      'Source/WTF/wtf/fast_float/LICENSE',
      'Source/WTF/wtf/simdutf/LICENSE-simdutf.txt',
      'Source/bmalloc/mimalloc/mimalloc/LICENSE',
    ],
  }),
);

// Bun credits ICU 79 in LICENSE.md.
components.push(
  await github({
    id: 'icu',
    name: 'ICU',
    repo: 'unicode-org/icu',
    ref: 'refs/tags/release-79.1',
    version: '79.1',
    license: 'Unicode-3.0 AND others listed in the file',
    // icu4c/LICENSE is a symlink to this file.
    paths: ['LICENSE'],
  }),
);

// C and C++ libraries from scripts/build/deps (libuv and SQLite are excluded: Windows only,
// and public domain).
const cDeps: (Omit<GitHubSpec, 'repo' | 'ref'> & { file: string })[] = [
  {
    file: 'boringssl',
    id: 'boringssl',
    name: 'BoringSSL',
    license: 'Apache-2.0 AND ISC AND OpenSSL AND SSLeay',
  },
  { file: 'brotli', id: 'brotli', name: 'Brotli', license: 'MIT' },
  { file: 'cares', id: 'c-ares', name: 'c-ares', license: 'MIT' },

  { file: 'highway', id: 'highway', name: 'Highway', license: 'Apache-2.0 OR BSD-3-Clause' },
  {
    file: 'libarchive',
    id: 'libarchive',
    name: 'libarchive',
    license: 'BSD-2-Clause AND others listed in COPYING',
  },
  { file: 'libdeflate', id: 'libdeflate', name: 'libdeflate', license: 'MIT' },
  {
    file: 'libjpeg-turbo',
    id: 'libjpeg-turbo',
    name: 'libjpeg-turbo',
    license: 'IJG AND BSD-3-Clause AND Zlib',
    extra: ['README.ijg'],
  },
  { file: 'libspng', id: 'libspng', name: 'libspng', license: 'BSD-2-Clause' },
  { file: 'libwebp', id: 'libwebp', name: 'libwebp', license: 'BSD-3-Clause' },
  { file: 'lolhtml', id: 'lol-html', name: 'lol-html', license: 'BSD-3-Clause' },
  {
    file: 'lshpack',
    id: 'ls-hpack',
    name: 'ls-hpack',
    license: 'MIT AND BSD-2-Clause',
    extra: [{ path: 'deps/xxhash/xxhash.h', header: true }],
  },
  { file: 'lsqpack', id: 'ls-qpack', name: 'ls-qpack', license: 'MIT' },
  { file: 'lsquic', id: 'lsquic', name: 'lsquic', license: 'MIT AND BSD-3-Clause' },
  { file: 'mimalloc', id: 'mimalloc', name: 'mimalloc', license: 'MIT' },
  {
    file: 'picohttpparser',
    id: 'picohttpparser',
    name: 'picohttpparser',
    license: 'MIT OR Artistic-1.0-Perl',
    paths: [{ path: 'picohttpparser.c', header: true }],
  },
  { file: 'rust-argon2', id: 'rust-argon2', name: 'rust-argon2', license: 'MIT OR Apache-2.0' },
  { file: 'tinycc', id: 'tinycc', name: 'TinyCC', license: 'LGPL-2.1-or-later' },
  { file: 'zlib', id: 'zlib-ng', name: 'zlib-ng', license: 'Zlib' },
  {
    file: 'zstd',
    id: 'zstd',
    name: 'Zstandard',
    license: 'BSD-3-Clause OR GPL-2.0-only',
    note: 'Dual-licensed; used here under BSD-3-Clause.',
  },
];
// Bun ported these libraries. Keep the last linked revisions as attribution sources.
const ports: Record<string, [string, string]> = {
  brotli: ['google/brotli', 'ed738e842d2fbdf2d6459e39267a633c4a9b2f5d'],
  'c-ares': ['c-ares/c-ares', 'c7a3138dcfe3bb0eaaf10c0c24c36dc66dc790ab'],
  libarchive: ['libarchive/libarchive', 'ded82291ab41d5e355831b96b0e1ff49e24d8939'],
  libdeflate: ['ebiggers/libdeflate', 'c8c56a20f8f621e6a966b716b31f1dedab6a41e3'],
  'libjpeg-turbo': ['libjpeg-turbo/libjpeg-turbo', 'e352b02f794f701407b39af08576035ba3360d60'],
  libspng: ['randy408/libspng', 'fb768002d4288590083a476af628e51c3f1d47cd'],
  libwebp: ['webmproject/libwebp', '4fa21912338357f89e4fd51cf2368325b59e9bd9'],
  'ls-hpack': ['litespeedtech/ls-hpack', '8905c024b6d052f083a3d11d0a169b3c2735c8a1'],
  mimalloc: ['oven-sh/mimalloc', '6a64e1ba7f5b2130d4efccb67ec87fd0003f0f6a'],
  picohttpparser: ['h2o/picohttpparser', '066d2b1e9ab820703db0837a7255d92d30f0c9f5'],
  'zlib-ng': ['zlib-ng/zlib-ng', '12731092979c6d07f42da27da673a9f6c7b13586'],
  zstd: ['facebook/zstd', 'f8745da6ff1ad1e7bab384bd1f9d742439278e99'],
};
for (const { file, ...spec } of cDeps) {
  const port = ports[spec.id];
  components.push(
    await github(
      port
        ? {
            ...spec,
            repo: port[0],
            ref: port[1],
            pinnedBy: 'iglo.memory',
            note: 'Bun derives code from this library.',
          }
        : { ...spec, ...(await depPin(file)) },
    ),
  );
}

// Rust standard library of the pinned nightly toolchain.
const channel = /channel = "nightly-(\d{4}-\d{2}-\d{2})"/.exec(
  await read('rust-toolchain.toml'),
)?.[1];
if (!channel) throw new Error('rust-toolchain.toml does not pin a nightly');
const manifest = new TextDecoder().decode(
  await get(`https://static.rust-lang.org/dist/${channel}/channel-rust-nightly.toml`),
);
const rustCommit =
  /\[pkg\.rust-std\]\nversion = "([^"]+)"\ngit_commit_hash = "([0-9a-f]{40})"/.exec(manifest);
if (!rustCommit) throw new Error('rust-std commit not found');
components.push(
  await github({
    id: 'rust-std',
    name: 'Rust standard library',
    repo: 'rust-lang/rust',
    ref: rustCommit[2] as string,
    version: `${rustCommit[1]} (commit ${rustCommit[2]})`,
    license: 'MIT OR Apache-2.0',
    paths: ['COPYRIGHT', 'LICENSE-MIT', 'LICENSE-APACHE'],
  }),
);

// crates.io crates linked into bun_runtime, and into the Rust standard library it is built
// with (normal dependencies, no proc-macros), on any release target. Each .crate is pinned by
// its Cargo.lock checksum.
for (const [file, repo] of [
  ['lolhtml', 'vendor/lolhtml'],
  ['rust-argon2', 'vendor/rust-argon2'],
] as const) {
  const pin = await depPin(file);
  await checkout(join(source, repo), pin.repo, pin.ref);
}
const rust = join(resolve(work), 'rust');
if (!existsSync(join(rust, '.git'))) {
  await Bun.write(join(rust, '.keep'), '');
  await run(['git', 'init', '-q', '.'], rust);
  await run(['git', 'sparse-checkout', 'set', '--no-cone', '/library/'], rust);
  await run(
    [
      'git',
      'fetch',
      '-q',
      '--depth',
      '1',
      '--filter=blob:none',
      'https://github.com/rust-lang/rust',
      rustCommit[2] as string,
    ],
    rust,
  );
  await run(['git', 'checkout', '-q', 'FETCH_HEAD'], rust);
}
if ((await run(['git', 'rev-parse', 'HEAD'], rust)).trim() !== rustCommit[2])
  throw new Error(`${rust} is not at ${rustCommit[2]}; remove it`);
type Metadata = {
  packages: {
    id: string;
    name: string;
    version: string;
    source: string | null;
    license: string | null;
    repository: string | null;
    targets: { kind: string[] }[];
  }[];
  resolve: {
    nodes: { id: string; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[];
  };
};
type Crate = {
  name: string;
  version: string;
  license: string;
  repository: string;
  targets: Set<string>;
  std: boolean;
};
const crates = new Map<string, Crate>();
const checksums = new Map<string, string>();
async function collectCrates(directory: string, roots: string[], std: boolean) {
  for (const target of targets) {
    const metadata = JSON.parse(
      await run(
        // The standard library workspace uses nightly-only Cargo features.
        [
          'env',
          'RUSTC_BOOTSTRAP=1',
          'cargo',
          'metadata',
          '--format-version',
          '1',
          '--locked',
          '--filter-platform',
          target,
        ],
        directory,
      ),
    ) as Metadata;
    const packages = new Map(metadata.packages.map((item) => [item.id, item]));
    const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
    const stack = metadata.packages
        .filter((item) => item.source === null && roots.includes(item.name))
        .map((item) => item.id),
      seen = new Set<string>();
    if (stack.length !== roots.length)
      throw new Error(`${directory}: ${roots.join(', ')} not found`);
    while (stack.length) {
      const id = stack.pop() as string,
        item = packages.get(id);
      if (!item || seen.has(id) || item.targets.some((t) => t.kind.includes('proc-macro')))
        continue;
      seen.add(id);
      for (const dep of nodes.get(id)?.deps ?? [])
        if (dep.dep_kinds.some((kind) => kind.kind === null)) stack.push(dep.pkg);
    }
    for (const id of seen) {
      const item = packages.get(id);
      if (!item?.source?.startsWith('registry+')) continue;
      const key = `${item.name}@${item.version}`;
      const entry = crates.get(key) ?? {
        name: item.name,
        version: item.version,
        license: item.license ?? 'unknown',
        repository: item.repository ?? '',
        targets: new Set<string>(),
        std,
      };
      entry.targets.add(target);
      entry.std &&= std;
      crates.set(key, entry);
    }
  }
  const lock = await Bun.file(join(directory, 'Cargo.lock')).text();
  for (const match of lock.matchAll(
    /name = "([^"]+)"\nversion = "([^"]+)"\nsource = "registry[^"]*"\nchecksum = "([0-9a-f]{64})"/g,
  ))
    checksums.set(`${match[1]}@${match[2]}`, match[3] as string);
}
await collectCrates(source, ['bun_runtime'], false);
await collectCrates(join(rust, 'library'), ['std', 'proc_macro', 'panic_abort'], true);
// Crates whose package and repository carry no license file at all.
const licenseFallbacks: Record<string, { repo: string; ref: string; path: string; note: string }> =
  {
    selectors: {
      repo: 'servo/servo',
      ref: '1127d08bb61f789189fb70d3712471df1b244df5',
      path: 'LICENSE',
      note: 'Neither the crate nor servo/stylo contains a license file; its source files state MPL-2.0. This is the MPL-2.0 text.',
    },
  };
const platformNote = (set: Set<string>, found = [...set]) =>
  found.length === targets.length
    ? undefined
    : found.every((target) => target.includes('linux'))
      ? 'Linux executables only.'
      : found.every((target) => target.includes('apple'))
        ? 'macOS executables only.'
        : `Targets: ${found.join(', ')}.`;
for (const crate of [...crates.values()].sort(
  (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
)) {
  const key = `${crate.name}@${crate.version}`,
    checksum = checksums.get(key);
  if (!checksum) throw new Error(`no Cargo.lock checksum for ${key}`);
  const url = `https://static.crates.io/crates/${crate.name}/${crate.name}-${crate.version}.crate`,
    bytes = await get(url);
  if (sha256(bytes) !== checksum) throw new Error(`${url} does not match Cargo.lock`);
  const prefix = `${crate.name}-${crate.version}/`,
    members = tarFiles(bytes);
  const files: LicenseFile[] = [...members]
    .filter(([path]) => path.startsWith(prefix) && isLicense(path.slice(prefix.length)))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => {
      utf8(content, `${url} ${path}`);
      return { path, sha256: sha256(content), bytes: content.byteLength };
    });
  let pinnedBy: 'iglo.memory' | undefined;
  let note =
    [crate.std ? 'A dependency of the Rust standard library.' : '', platformNote(crate.targets)]
      .filter(Boolean)
      .join(' ') || undefined;
  if (files.length === 0) {
    // The crate ships no license file: take the ones in its repository at the packaged commit.
    const vcs = members.get(`${prefix}.cargo_vcs_info.json`),
      repo = /^https:\/\/github\.com\/([^/]+\/[^/.]+)/.exec(crate.repository)?.[1];
    const info = vcs
      ? (JSON.parse(new TextDecoder().decode(vcs)) as {
          git?: { sha1?: string };
          path_in_vcs?: string;
        })
      : {};
    const commit = info.git?.sha1;
    if (!repo || !commit) throw new Error(`${key} has no license file and no GitHub commit`);
    let paths = info.path_in_vcs ? await rootLicenses(repo, commit, info.path_in_vcs) : [];
    if (paths.length === 0) paths = await rootLicenses(repo, commit);
    const fallback = licenseFallbacks[crate.name];
    if (paths.length > 0) {
      for (const path of paths) files.push(await rawFile(repo, commit, path));
      note = [
        `The crate contains no license file; these are from ${repo} at commit ${commit}, the commit it was packaged from.`,
        note,
      ]
        .filter(Boolean)
        .join(' ');
    } else if (fallback) {
      const fallbackCommit = await resolveRef(fallback.repo, fallback.ref);
      files.push(await rawFile(fallback.repo, fallbackCommit, fallback.path));
      pinnedBy = 'iglo.memory';
      note = [`${fallback.note} Text from ${fallback.repo} at commit ${fallbackCommit}.`, note]
        .filter(Boolean)
        .join(' ');
    } else throw new Error(`${key}: no license file in ${repo}@${commit}`);
  }
  components.push({
    id: `crate:${key}`,
    name: `${crate.name} (Rust crate)`,
    version: crate.version,
    license: crate.license,
    source: `https://crates.io/crates/${crate.name}/${crate.version}`,
    ...(note ? { note } : {}),
    ...(pinnedBy ? { pinnedBy } : {}),
    archive: { url, sha256: checksum, bytes: bytes.byteLength },
    files,
  });
}

// npm packages bundled into Bun's browser polyfills (src/node-fallbacks), pinned by bun.lock.
type LockEntry = [string, string, { dependencies?: Record<string, string> }, string];
const fallbacks = JSON.parse(
  (await read('src/node-fallbacks/bun.lock')).replace(/,(\s*[}\]])/g, '$1'),
) as {
  workspaces: Record<string, { dependencies: Record<string, string> }>;
  packages: Record<string, LockEntry>;
};
const queue = Object.keys(fallbacks.workspaces['']?.dependencies ?? {}).map((name) => ({
  key: name,
  name,
}));
const npm = new Map<string, LockEntry>();
while (queue.length) {
  const { key, name } = queue.pop() as { key: string; name: string };
  const entry = fallbacks.packages[key] ?? fallbacks.packages[name];
  if (!entry) throw new Error(`bun.lock has no ${key}`);
  if (npm.has(entry[0])) continue;
  npm.set(entry[0], entry);
  const owner = fallbacks.packages[key] ? key : name;
  for (const dep of Object.keys(entry[2].dependencies ?? {}))
    queue.push({ key: `${owner}/${dep}`, name: dep });
}
for (const [spec, entry] of [...npm].sort(([a], [b]) => a.localeCompare(b))) {
  const at = spec.lastIndexOf('@'),
    name = spec.slice(0, at),
    version = spec.slice(at + 1);
  const url = `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`,
    bytes = await get(url),
    [algorithm, digest] = entry[3].split('-');
  if (
    algorithm !== 'sha512' ||
    new Bun.CryptoHasher('sha512').update(bytes).digest('base64') !== digest
  )
    throw new Error(`${url} does not match bun.lock`);
  const files: LicenseFile[] = [...tarFiles(bytes)]
    .filter(([path]) => isLicense(path.slice(path.indexOf('/') + 1)))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => {
      utf8(content, `${url} ${path}`);
      return { path, sha256: sha256(content), bytes: content.byteLength };
    });
  let note: string | undefined;
  if (files.length === 0) {
    // Some packages state their license only in a README section.
    const [path, content] =
      [...tarFiles(bytes)].find(([member]) => /^[^/]+\/readme(\.md|\.markdown)?$/i.test(member)) ??
      [];
    const lines = content ? utf8(content, `${url} ${path}`).split('\n') : [];
    const start = lines.findIndex((line) => /^#+\s*licen[cs]e/i.test(line));
    let end = lines.length;
    while (end > start && !lines[end - 1]?.trim()) end--;
    if (!path || !content || start < 0)
      throw new Error(`${spec} has no license file or README license section`);
    files.push({
      path,
      sha256: sha256(content),
      bytes: content.byteLength,
      lines: [start + 1, end],
    });
    note = 'The package contains no license file; this is the license section of its README.';
  }
  const packageJson = JSON.parse(
    new TextDecoder().decode(
      [...tarFiles(bytes)].find(([path]) => /^[^/]+\/package\.json$/.test(path))?.[1],
    ),
  ) as { license?: string };
  components.push({
    id: `npm:${spec}`,
    name: `${name} (npm package, Bun's browser polyfills)`,
    version,
    license: packageJson.license ?? 'see file',
    source: `https://www.npmjs.com/package/${name}/v/${version}`,
    ...(note ? { note } : {}),
    archive: { url, sha256: sha256(bytes), bytes: bytes.byteLength },
    files,
  });
}

// Node.js headers Bun compiles its Node-API and V8 compatibility layers against.
const nodeVersion = /nodejs:\s*\{\s*version: "([^"]+)"/.exec(
  await read('scripts/build/ci-images/spec.ts'),
)?.[1];
if (!nodeVersion) throw new Error('NODEJS_VERSION not found');
components.push(
  await github({
    id: 'nodejs',
    name: 'Node.js headers',
    repo: 'nodejs/node',
    ref: `refs/tags/v${nodeVersion}`,
    version: `v${nodeVersion}`,
    license: 'MIT AND others listed in the file',
    paths: ['LICENSE'],
  }),
);

// Code in Bun's repository under its own license, and credits Bun's LICENSE.md lists
// without a pin in its build configuration. Those pins are the upstream heads on 2026-12-03.
components.push(
  await github({
    id: 'bun-bundled',
    name: 'Bun bundled code and upstream credits (clap, uWebSockets, type checker, lint and format tools)',
    repo: 'oven-sh/bun',
    ref: bun.commit,
    version: bun.tag,
    license: 'MIT AND Apache-2.0',
    paths: [
      'src/clap/LICENSE',
      'packages/bun-uws/LICENSE',
      'test/cli/check/typescript-go/LICENSE',
      'test/cli/check/typescript-go/NOTICE.txt',
      ...readdirSync(join(source, 'test/cli/lint/conformance/licenses'))
        .sort()
        .map((name) => 'test/cli/lint/conformance/licenses/' + name),
    ],
  }),
  await github({
    id: 'esbuild',
    pinnedBy: 'iglo.memory',
    name: 'esbuild',
    repo: 'evanw/esbuild',
    ref: 'f6058f8364fe7ab91ca57a83e02577ed74c9cae4',
    license: 'MIT',
    note: "Bun's transpiler, CSS lexer and module resolver are a port of esbuild. Bun pins no esbuild revision.",
  }),
  await github({
    id: 'uucode',
    pinnedBy: 'iglo.memory',
    name: 'uucode',
    repo: 'jacobsandlund/uucode',
    ref: '1fb73433bba5d93366c57f23ff2e9d7939746500',
    license: 'MIT',
    note: "Bun's grapheme breaking is ported from uucode. Bun pins no uucode revision.",
  }),
  await github({
    id: 'libbase64',
    pinnedBy: 'iglo.memory',
    name: 'libbase64',
    repo: 'aklomp/base64',
    ref: '12a2a2a46d7163dd57d88b2f4ed0810f2a00a54b',
    license: 'BSD-2-Clause',
    note: "Credited in Bun's LICENSE.md. Bun pins no libbase64 revision.",
  }),
  await github({
    id: 'libcxxabi',
    name: 'LLVM libc++abi (__cxa_thread_atexit fallback)',
    repo: 'llvm/llvm-project',
    ref: 'refs/tags/llvmorg-19.1.0',
    version: 'llvmorg-19.1.0',
    license: 'Apache-2.0 WITH LLVM-exception',
    paths: ['libcxxabi/LICENSE.TXT'],
  }),
);

const result: RuntimeLicenses = {
  bun: { version: bun.version, commit: bun.commit, webkit: bun.webkit },
  components,
};
await Bun.write(output, JSON.stringify(result, null, 2) + '\n');
await run([join(root, 'node_modules/.bin/oxfmt'), '--write', output], root);
console.log(
  `${components.length} components, ${components.reduce((n, c) => n + c.files.length, 0)} files -> ${output}`,
);
