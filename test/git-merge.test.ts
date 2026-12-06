import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildIndex } from '@/src/build-index';
import { prepare } from '@/src/prepare';
import { gc, search } from '@/src/search';
import { GITATTRIBUTES_LINE } from '@/src/vectors';
import { cleanup, fixture } from '@/test/helpers';
import { embedder, keysOf, profileFolder, quiet, SMALL, storeFiles } from '@/test/v1-fixture';

afterEach(cleanup);
const key = () => 'key';

function git(root: string, ...args: string[]) {
  const home = join(root, '..', 'home');
  mkdirSync(home, { recursive: true });
  const result = Bun.spawnSync(['git', ...args], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
  return {
    exit: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}
function write(root: string, path: string, text: string) {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), text);
}

test('two branches that prepare their notes merge without a conflict', async () => {
  const root = join(fixture(), 'repo');
  mkdirSync(root);
  expect(git(root, 'init', '-q', '-b', 'main').exit).toBe(0);
  write(root, '.agent/memory.json', JSON.stringify(SMALL));
  write(root, '.agent/knowledge/a.md', '# Alpha\n\nAlpha ships on Mondays.\n');
  mkdirSync(join(root, '.agent/decisions'));
  await prepare(root, SMALL, embedder(8).embedding, key);
  expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe(GITATTRIBUTES_LINE + '\n');
  git(root, 'add', '-A');
  expect(git(root, 'commit', '-qm', 'base').exit).toBe(0);

  const shared = '# Shared\n\nBoth branches wrote this passage.\n';
  // Branch one: a new note and the shared one, embedded with one set of bytes.
  git(root, 'switch', '-q', '-c', 'one');
  write(root, '.agent/knowledge/b.md', '# Beta\n\nBeta ships on Tuesdays.\n');
  write(root, '.agent/knowledge/shared.md', shared);
  await prepare(root, SMALL, embedder(8, 'one').embedding, key);
  git(root, 'add', '-A');
  expect(git(root, 'commit', '-qm', 'one').exit).toBe(0);

  // Branch two: another note, an edit, and the same shared passage with other bytes.
  git(root, 'switch', '-q', 'main');
  git(root, 'switch', '-q', '-c', 'two');
  write(root, '.agent/decisions/c.md', '# Gamma\n\nWe chose gamma.\n');
  write(root, '.agent/knowledge/a.md', '# Alpha\n\nAlpha ships on Fridays now.\n');
  write(root, '.agent/knowledge/shared.md', shared);
  await prepare(root, SMALL, embedder(8, 'two').embedding, key);
  git(root, 'add', '-A');
  expect(git(root, 'commit', '-qm', 'two').exit).toBe(0);

  const merge = git(root, 'merge', '-q', '--no-edit', 'one');
  expect(merge.exit).toBe(0);
  expect(git(root, 'diff', '--name-only', '--diff-filter=U').stdout).toBe('');
  expect(git(root, 'status', '--porcelain').stdout).toBe('');
  expect(git(root, 'grep', '-l', '<<<<<<<').stdout).toBe('');
  // Vector files are binary to Git.
  const vector = storeFiles(root).find((path) => path.endsWith('.f32'))!;
  expect(git(root, 'check-attr', 'binary', '--', vector).stdout).toContain('binary: set');

  // The shared passage now has two files: the first by name wins, on every machine.
  const units = keysOf(root, SMALL);
  const sharedKey = units.find(({ unit }) => unit.source.endsWith('shared.md'))!.key;
  const bucket = join(profileFolder(root, SMALL), sharedKey.slice(0, 2));
  const variants = readdirSync(bucket)
    .filter((name) => name.startsWith(sharedKey))
    .sort();
  expect(variants).toHaveLength(2);
  const built = buildIndex(root, SMALL);
  expect(built.stats).toMatchObject({ unembedded: 0, invalid: [] });
  expect(Buffer.from(built.vectors.get(sharedKey)!.buffer)).toEqual(
    readFileSync(join(bucket, variants[0]!)),
  );
  const result = await search(root, SMALL, 'shared passage', embedder(8).embedding, key, quiet);
  expect(result).toMatchObject({ found: true, stale: false });
  // gc keeps the winner and drops the loser and the vectors of the old Alpha text.
  const collected = await gc(root, SMALL);
  expect(collected.removed).toBeGreaterThanOrEqual(1);
  expect(readdirSync(bucket).filter((name) => name.startsWith(sharedKey))).toEqual([variants[0]!]);
  expect(buildIndex(root, SMALL).stats).toMatchObject({
    unembedded: 0,
    vectors: new Set(units.map(({ key }) => key)).size,
  });
});
