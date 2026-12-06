import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scanSources, sourceHashes, type ScanReuse, type StoredSource } from '@/src/chunks';
import { AppError, errorResponse } from '@/src/errors';
import { buildIndex } from '@/src/build-index';
import { cleanup, cli, fixture, repository } from '@/test/helpers';
afterEach(cleanup);

const root0 = process.getuid?.() === 0;

function notes(files: Record<string, string | Buffer> = {}) {
  const root = fixture();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
function failure(run: () => unknown) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('SOURCE_INVALID');
    return errorResponse(error).error;
  }
  throw new Error('expected SOURCE_INVALID');
}
/** A `reuse.previous` whose lookup runs `swap` on the file just before it is read. */
function racing(root: string, swap: (path: string) => void): ScanReuse {
  const previous = {
    get(source: string) {
      swap(join(root, source));
      return undefined;
    },
  } as unknown as ReadonlyMap<string, StoredSource>;
  return { previous, racyAfter: 0n };
}

test('each reason names the repository-relative path', () => {
  const cases: [string, (root: string) => void, string, string][] = [
    [
      'symlinked file',
      (root) =>
        symlinkSync(join(root, '.agent/knowledge/a.md'), join(root, '.agent/knowledge/b.md')),
      '.agent/knowledge/b.md',
      'symlink',
    ],
    [
      'symlinked folder',
      (root) => symlinkSync(join(root, '.agent/knowledge'), join(root, '.agent/decisions/linked')),
      '.agent/decisions/linked',
      'symlink',
    ],
    [
      'symlinked root',
      (root) => {
        rmSync(join(root, '.agent/decisions'), { recursive: true });
        symlinkSync(join(root, '.agent/knowledge'), join(root, '.agent/decisions'));
      },
      '.agent/decisions',
      'symlink',
    ],
    [
      'invalid UTF-8',
      (root) => writeFileSync(join(root, '.agent/knowledge/sub/bad.md'), Buffer.from([0xff, 0xfe])),
      '.agent/knowledge/sub/bad.md',
      'invalid_utf8',
    ],
    [
      'a root that is a file',
      (root) => {
        rmSync(join(root, '.agent/decisions'), { recursive: true });
        writeFileSync(join(root, '.agent/decisions'), '');
      },
      '.agent/decisions',
      'not_directory',
    ],
    [
      '.agent that is a file',
      (root) => {
        rmSync(join(root, '.agent'), { recursive: true });
        writeFileSync(join(root, '.agent'), '');
      },
      '.agent',
      'not_directory',
    ],
  ];
  for (const [, setup, path, reason] of cases) {
    const root = notes({
      '.agent/knowledge/a.md': '# A\nOne.',
      '.agent/knowledge/sub/ok.md': 'ok',
    });
    setup(root);
    const scan = failure(() => scanSources(root, 'p'));
    expect(scan).toMatchObject({ reason, files: [{ path, reason }], fileCount: 1 });
    // status reads through the same walk.
    expect(failure(() => sourceHashes(root))).toEqual(scan);
  }
});

test.skipIf(root0)('unreadable files and folders are named', () => {
  const root = notes({
    '.agent/knowledge/a.md': 'one',
    '.agent/knowledge/locked/b.md': 'two',
  });
  chmodSync(join(root, '.agent/knowledge/a.md'), 0o000);
  chmodSync(join(root, '.agent/knowledge/locked'), 0o000);
  try {
    const error = failure(() => scanSources(root, 'p'));
    expect(error).toMatchObject({
      reason: 'unreadable',
      files: [
        { path: '.agent/knowledge/a.md', reason: 'unreadable' },
        { path: '.agent/knowledge/locked', reason: 'unreadable' },
      ],
      fileCount: 2,
    });
    expect(error.action).toContain('chmod u+r');
  } finally {
    chmodSync(join(root, '.agent/knowledge/locked'), 0o755);
  }
});

test('a file swapped during the scan for a folder or a symlink is named', () => {
  const root = notes({ '.agent/knowledge/a.md': 'one' });
  const folder = racing(root, (path) => {
    rmSync(path);
    mkdirSync(path);
  });
  expect(failure(() => scanSources(root, 'p', undefined, folder))).toMatchObject({
    files: [{ path: '.agent/knowledge/a.md', reason: 'not_regular_file' }],
  });
  rmSync(join(root, '.agent/knowledge/a.md'), { recursive: true });
  writeFileSync(join(root, '.agent/knowledge/a.md'), 'one');
  writeFileSync(join(root, '.agent/knowledge/target'), 'two');
  const link = racing(root, (path) => {
    rmSync(path);
    symlinkSync(join(root, '.agent/knowledge/target'), path);
  });
  expect(failure(() => scanSources(root, 'p', undefined, link))).toMatchObject({
    files: [{ path: '.agent/knowledge/a.md', reason: 'symlink' }],
  });
});

test('a folder swapped for a symlink before it is listed is named, not followed', () => {
  const root = notes({ '.agent/knowledge/a.md': 'one', '.agent/knowledge/b/x.md': 'two' });
  const outside = fixture();
  writeFileSync(join(outside, 'secret.md'), '# Secret\noutside-secret-text');
  const swap = racing(root, (path) => {
    if (!path.endsWith('/a.md')) return;
    rmSync(join(root, '.agent/knowledge/b'), { recursive: true });
    symlinkSync(outside, join(root, '.agent/knowledge/b'));
  });
  let result: unknown;
  const error = failure(() => (result = scanSources(root, 'p', undefined, swap)));
  expect(result).toBeUndefined();
  expect(error).toMatchObject({
    reason: 'symlink',
    files: [{ path: '.agent/knowledge/b', reason: 'symlink' }],
    fileCount: 1,
  });
  expect(JSON.stringify(error)).not.toContain('outside-secret-text');
});

test('a missing .agent is both roots missing, not unreadable', () => {
  const root = notes({ '.agent/knowledge/a.md': 'one' });
  rmSync(join(root, '.agent'), { recursive: true });
  expect(scanSources(root, 'p')).toMatchObject({
    documents: 0,
    missing: ['.agent/knowledge', '.agent/decisions'],
  });
  expect(sourceHashes(root).size).toBe(0);
  // status and search build an empty index, as for a missing root.
  const built = buildIndex(root, { project: 'p', embedding: { model: 'qwen/qwen3-embedding-8b' } });
  expect(built.index.documents).toBe(0);
  expect(built.stats).toMatchObject({ vectors: 0, unembedded: 0 });
});

// APFS and HFS+ refuse names that are not UTF-8 (EILSEQ), so this cannot run on macOS.
test.skipIf(process.platform === 'darwin')(
  'a name that is not UTF-8 is named as invalid_filename',
  () => {
    const root = notes({ '.agent/knowledge/ok\uFFFD.md': '# Ok\nfine' });
    // A real U+FFFD in a name is valid UTF-8 and indexed.
    expect(scanSources(root, 'p').sources.map((source) => source.source)).toEqual([
      '.agent/knowledge/ok\uFFFD.md',
    ]);
    const knowledge = Buffer.from(join(root, '.agent/knowledge/'));
    writeFileSync(Buffer.concat([knowledge, Buffer.from('bad\xff.md', 'latin1')]), 'one');
    const folder = Buffer.concat([knowledge, Buffer.from('dir\xfe', 'latin1')]);
    mkdirSync(folder);
    writeFileSync(Buffer.concat([folder, Buffer.from('/x.md')]), 'two');
    // Not indexed, so not reported.
    writeFileSync(Buffer.concat([knowledge, Buffer.from('skip\xff.txt', 'latin1')]), 'three');
    const error = failure(() => scanSources(root, 'p'));
    expect(error).toMatchObject({
      reason: 'invalid_filename',
      files: [
        { path: '.agent/knowledge/bad\uFFFD.md', reason: 'invalid_filename' },
        { path: '.agent/knowledge/dir\uFFFD', reason: 'invalid_filename' },
      ],
      fileCount: 2,
    });
    expect(error.action).toStartWith('Rename each listed file or folder to a valid UTF-8 name');
    expect(failure(() => sourceHashes(root))).toEqual(error);
  },
);

// macOS file systems refuse names that are not UTF-8.
test.skipIf(process.platform === 'darwin')(
  'a name that is not UTF-8 beside the real name it lists as is reported once, never visited',
  () => {
    const root = notes({
      '.agent/knowledge/a\uFFFD.md': '# Real\nreal',
      '.agent/knowledge/b.md': '# B\nfine',
    });
    const knowledge = Buffer.from(join(root, '.agent/knowledge/'));
    writeFileSync(Buffer.concat([knowledge, Buffer.from('a\xff.md', 'latin1')]), 'bad');
    const error = failure(() => scanSources(root, 'p'));
    expect(error).toMatchObject({
      reason: 'invalid_filename',
      files: [{ path: '.agent/knowledge/a\uFFFD.md', reason: 'invalid_filename' }],
      fileCount: 1,
    });
    // status agrees with prepare.
    expect(failure(() => sourceHashes(root))).toEqual(error);
    // Two bad names that list alike, and no real one: still one path.
    rmSync(join(root, '.agent/knowledge/a\uFFFD.md'));
    writeFileSync(Buffer.concat([knowledge, Buffer.from('a\xfe.md', 'latin1')]), 'bad');
    expect(failure(() => scanSources(root, 'p'))).toMatchObject({
      files: [{ path: '.agent/knowledge/a\uFFFD.md', reason: 'invalid_filename' }],
      fileCount: 1,
    });
  },
);

test('a note that cannot be chunked is unprocessable', () => {
  const root = notes({ '.agent/knowledge/a.md': '# A\nsecret-note-text' });
  // A lone surrogate in the project name fails the context prefix of every passage.
  expect(failure(() => scanSources(root, '\uD800'))).toMatchObject({
    reason: 'unprocessable',
    files: [{ path: '.agent/knowledge/a.md', reason: 'unprocessable' }],
  });
});

test('every offending file is counted, the first 20 listed, each reason with its action', () => {
  const files: Record<string, string | Buffer> = { '.agent/decisions/z.md': 'fine' };
  for (let i = 10; i < 35; i++) files[`.agent/knowledge/n${i}.md`] = Buffer.from([0xc3, 0x28]);
  const root = notes(files);
  symlinkSync(join(root, '.agent/decisions/z.md'), join(root, '.agent/knowledge/a.md'));
  const error = failure(() => scanSources(root, 'p'));
  expect(error.fileCount).toBe(26);
  expect(error.files).toHaveLength(20);
  expect(error.files![0]).toEqual({ path: '.agent/knowledge/a.md', reason: 'symlink' });
  expect(error.files![1]).toEqual({ path: '.agent/knowledge/n10.md', reason: 'invalid_utf8' });
  expect(error.files!.at(-1)).toEqual({ path: '.agent/knowledge/n28.md', reason: 'invalid_utf8' });
  expect(error.reason).toBe('symlink');
  expect(error.action).toContain('Replace each symlink');
  expect(error.action).toContain('Re-save each listed file as UTF-8');
  expect(error.action).toEndWith('Then run iglo.memory prepare.');
  expect(error.retryable).toBe(false);
});

test('no absolute path, exception text or note text leaks', () => {
  const root = notes({
    '.agent/knowledge/a.md': '# A\nsecret-note-text',
    '.agent/knowledge/b.md': Buffer.concat([Buffer.from('secret-note-text '), Buffer.from([0xff])]),
  });
  symlinkSync('/etc/hostname', join(root, '.agent/knowledge/c.md'));
  const outputs = [
    JSON.stringify(failure(() => scanSources(root, 'p'))),
    JSON.stringify(failure(() => scanSources(root, '\uD800'))),
    JSON.stringify(failure(() => scanSources(root, 'p', undefined, racing(root, rmSync)))),
  ];
  for (const output of outputs) {
    expect(output).toContain('.agent/knowledge/');
    for (const leak of [
      root,
      '/etc',
      'secret-note-text',
      'ELOOP',
      'ENOENT',
      'EACCES',
      'TypeError',
      'ERR_',
      'Invalid file',
      'errno',
      'syscall',
    ])
      expect(output).not.toContain(leak);
  }
});

test('prepare reports the offending files through the CLI', async () => {
  const root = repository();
  const home = fixture();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(
    join(root, '.agent/memory.json'),
    JSON.stringify({ project: 'p', embedding: { model: 'openai/text-embedding-3-small' } }),
  );
  writeFileSync(join(root, '.agent/knowledge/bad.md'), Buffer.from([0xff, 0xfe]));
  const prepared = await cli(root, home, ['prepare'], 'dummy-key');
  expect(prepared.exit).not.toBe(0);
  expect(prepared.value.error).toMatchObject({
    code: 'SOURCE_INVALID',
    reason: 'invalid_utf8',
    files: [{ path: '.agent/knowledge/bad.md', reason: 'invalid_utf8' }],
    fileCount: 1,
    action: 'Re-save each listed file as UTF-8. Then run iglo.memory prepare.',
  });
  expect(prepared.stdout).not.toContain(root);
  // status builds the index from the same walk, so it names the same file.
  const status = await cli(root, home, ['status']);
  expect(status.exit).toBe(1);
  expect(status.value.error).toEqual(prepared.value.error);
});
