import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  scanSources,
  sourceHashes,
  sourceWalk,
  walkSources,
  type ScanReuse,
  type WalkOptions,
} from '@/src/chunks';
import { AppError, errorResponse } from '@/src/errors';
import { readBytes } from '@/src/files';
import { cleanup, fixture } from '@/test/helpers';
afterEach(cleanup);

// The walk goes by file descriptor only on Linux (/proc/self/fd); elsewhere it is
// the path walk that test/source-invalid.test.ts covers.
const notLinux = process.platform !== 'linux';

function notes(files: Record<string, string>) {
  const root = fixture();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
/** A folder outside the repository with a note that must never be read. */
function outside() {
  const folder = fixture();
  writeFileSync(join(folder, 'a.md'), '# Secret\noutside-secret-text');
  writeFileSync(join(folder, 'secret.md'), '# Secret\noutside-secret-text');
  return folder;
}
/** Moves `relative` out of the repository and puts a symlink to `target` in its place. */
function swapForSymlink(root: string, relative: string, target: string) {
  renameSync(join(root, relative), join(fixture(), 'moved'));
  symlinkSync(target, join(root, relative));
}
/** Walks `root`, reading each visited note; returns what was read and the error, if any. */
function walk(root: string, options?: WalkOptions, before?: (source: string) => void) {
  const read: Record<string, string> = {};
  const paths: string[] = [];
  let error: Record<string, unknown> | undefined;
  try {
    walkSources(
      root,
      (source, path) => {
        before?.(source);
        paths.push(path);
        read[source] = readBytes(path).toString();
      },
      options,
    );
  } catch (caught) {
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('SOURCE_INVALID');
    error = errorResponse(caught).error as Record<string, unknown>;
  }
  return { read, paths, error };
}
const openDescriptors = () => readdirSync('/proc/self/fd').length;

test.skipIf(notLinux)(
  'a folder swapped for a symlink after it is opened is named, and the outside never read',
  () => {
    for (const swapped of ['.agent/knowledge', '.agent/knowledge/sub']) {
      const root = notes({
        '.agent/knowledge/top.md': '# Top\ninside-top',
        '.agent/knowledge/sub/x.md': '# X\ninside-x',
        '.agent/decisions/d.md': '# D\ninside-d',
      });
      const target = outside();
      const listing = (relative: string) => {
        if (relative === swapped) swapForSymlink(root, swapped, target);
      };
      const { read, error } = walk(root, { listing });
      expect(JSON.stringify(read)).not.toContain('outside-secret-text');
      // The folder that was opened is the one listed and read.
      expect(read['.agent/knowledge/sub/x.md']).toBe('# X\ninside-x');
      expect(error).toMatchObject({
        reason: 'symlink',
        files: [{ path: swapped, reason: 'symlink' }],
        fileCount: 1,
      });
      // The path walk (macOS, no /proc) follows the same swap: the limit the docs state.
      const path = notes({ '.agent/knowledge/sub/x.md': '# X\ninside-x' });
      const followed = walk(path, {
        proc: undefined,
        listing: (relative) => {
          if (relative === swapped) swapForSymlink(path, swapped, outside());
        },
      });
      expect(JSON.stringify(followed.read)).toContain('outside-secret-text');
    }
  },
);

test.skipIf(notLinux)("a note's parent swapped before the note is opened is refused", () => {
  for (const [replace, reason] of [
    [(root: string) => swapForSymlink(root, '.agent/knowledge/sub', outside()), 'symlink'],
    [
      (root: string) => {
        renameSync(join(root, '.agent/knowledge/sub'), join(fixture(), 'moved'));
        writeFileSync(join(root, '.agent/knowledge/sub'), 'a file');
      },
      'not_directory',
    ],
  ] as const) {
    const root = notes({
      '.agent/knowledge/sub/a.md': '# A\ninside-a',
      '.agent/knowledge/sub/b.md': '# B\ninside-b',
    });
    const { read, error } = walk(root, undefined, (source) => {
      if (source === '.agent/knowledge/sub/a.md') replace(root);
    });
    expect(JSON.stringify(read)).not.toContain('outside-secret-text');
    expect(read['.agent/knowledge/sub/a.md']).toBe('# A\ninside-a');
    expect(error).toMatchObject({
      reason,
      files: [{ path: '.agent/knowledge/sub', reason }],
      fileCount: 1,
    });
  }
  // prepare refuses it the same way: its lookup of the stored source runs right before the read.
  const root = notes({ '.agent/knowledge/sub/a.md': '# A\ninside-a' });
  const previous = {
    get(source: string) {
      if (source === '.agent/knowledge/sub/a.md')
        swapForSymlink(root, '.agent/knowledge/sub', outside());
      return undefined;
    },
  } as unknown as ScanReuse['previous'];
  let error: unknown;
  try {
    scanSources(root, 'p', undefined, { previous, racyAfter: 0n });
  } catch (caught) {
    error = caught;
  }
  expect(errorResponse(error).error).toMatchObject({
    code: 'SOURCE_INVALID',
    files: [{ path: '.agent/knowledge/sub', reason: 'symlink' }],
  });
});

test.skipIf(notLinux)('a folder renamed or removed after it is opened is not an error', () => {
  const renames: Record<string, (root: string) => void> = {
    'a folder renamed in place': (root) =>
      renameSync(join(root, '.agent/knowledge/sub'), join(root, '.agent/knowledge/sub2')),
    'a source root moved away': (root) =>
      renameSync(join(root, '.agent/knowledge'), join(fixture(), 'moved')),
  };
  for (const rename of Object.values(renames)) {
    const root = notes({
      '.agent/knowledge/sub/a.md': '# A\ninside-a',
      '.agent/knowledge/sub/b.md': '# B\ninside-b',
      '.agent/decisions/d.md': '# D\ninside-d',
    });
    const { read, error } = walk(root, undefined, (source) => {
      if (source === '.agent/knowledge/sub/a.md') rename(root);
    });
    // The folder that was opened is read to its end; the next scan sees the change.
    expect(error).toBeUndefined();
    expect(read).toEqual({
      '.agent/knowledge/sub/a.md': '# A\ninside-a',
      '.agent/knowledge/sub/b.md': '# B\ninside-b',
      '.agent/decisions/d.md': '# D\ninside-d',
    });
  }
});

test('status names the walk: by descriptor on Linux, by path elsewhere or without /proc', () => {
  const root = fixture();
  expect(sourceWalk(root)).toBe(notLinux ? 'path' : 'descriptor');
  for (const proc of [join(root, 'no-proc'), fixture()])
    expect(sourceWalk(root, proc)).toBe('path');
  expect(sourceWalk(join(root, 'missing'))).toBe('path');
});

test.skipIf(notLinux)('every descriptor is closed, and one folder per depth is open', () => {
  const root = notes({
    '.agent/knowledge/a/b/c/x.md': '# X\none',
    '.agent/knowledge/a/y.md': '# Y\ntwo',
    '.agent/decisions/d.md': '# D\nthree',
  });
  scanSources(root, 'p');
  const before = openDescriptors();
  scanSources(root, 'p');
  sourceHashes(root);
  expect(openDescriptors()).toBe(before);
  // At the deepest note: .agent, knowledge, a, b and c.
  const open: Record<string, number> = {};
  walkSources(root, (source) => (open[source] = openDescriptors() - before));
  expect(open).toEqual({
    '.agent/decisions/d.md': 2,
    '.agent/knowledge/a/b/c/x.md': 5,
    '.agent/knowledge/a/y.md': 3,
  });
  // A failing walk, a throwing visit and a refused swap close theirs too.
  writeFileSync(join(root, '.agent/knowledge/a/bad.md'), Buffer.from([0xff]));
  expect(() => scanSources(root, 'p')).toThrow(AppError);
  expect(() =>
    walkSources(root, () => {
      throw new Error('visit failed');
    }),
  ).toThrow(AppError);
  walk(root, {
    listing: (relative) => {
      if (relative === '.agent/knowledge/a/b') swapForSymlink(root, relative, outside());
    },
  });
  expect(openDescriptors()).toBe(before);
});

test.skipIf(notLinux)('without /proc the walk goes by path, with the same result', () => {
  const root = notes({
    '.agent/knowledge/a.md': '# A\none',
    '.agent/knowledge/sub/b.md': '# B\ntwo',
    '.agent/decisions/d.md': '# D\nthree',
  });
  const byDescriptor = walk(root);
  expect(byDescriptor.paths.every((path) => path.startsWith('/proc/self/fd/'))).toBe(true);
  const before = openDescriptors();
  for (const proc of [join(root, 'no-proc'), fixture(), undefined]) {
    const byPath = walk(root, { proc });
    // The descriptor that tested /proc is closed.
    expect(openDescriptors()).toBe(before);
    expect(byPath.read).toEqual(byDescriptor.read);
    expect(byPath.paths).toEqual(
      Object.keys(byDescriptor.read).map((source) => join(root, source)),
    );
  }
  expect(Object.keys(byDescriptor.read)).toEqual([
    '.agent/knowledge/a.md',
    '.agent/knowledge/sub/b.md',
    '.agent/decisions/d.md',
  ]);
});
