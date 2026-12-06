import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { GITATTRIBUTES_LINE } from '@/src/vectors';
import { cleanup, cli, fixture, repository } from '@/test/helpers';

afterEach(cleanup);

test('init --no-credentials sets up the repository without asking for a key', async () => {
  const root = repository();
  const home = fixture();
  const result = await cli(root, home, ['init', '--no-credentials']);
  expect(result.exit).toBe(0);
  expect(result.value).toEqual({
    responseVersion: 3,
    project: expect.any(String),
    credentialSource: 'missing',
    credentialsSaved: false,
    credentialsMigrated: false,
  });
  expect(result.stderr).toContain('memory-vectors');
  expect(JSON.parse(readFileSync(join(root, '.agent/memory.json'), 'utf8'))).toMatchObject({
    embedding: { model: 'qwen/qwen3-embedding-8b' },
  });
  expect(readdirSync(join(root, '.agent/memory-vectors/v1'))).toEqual([]);
  expect(existsSync(join(root, '.agent/memory-index'))).toBe(false);
  for (const name of ['knowledge', 'decisions'])
    expect(existsSync(join(root, '.agent', name, '.gitkeep'))).toBe(true);
  expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe(GITATTRIBUTES_LINE + '\n');
  // No credentials file was written.
  expect(existsSync(join(home, '.config/iglo.memory'))).toBe(false);
  // Again: nothing doubles.
  expect((await cli(root, home, ['init', '--no-credentials'])).exit).toBe(0);
  expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe(GITATTRIBUTES_LINE + '\n');
  // With a key in the environment it reports that key's source.
  const keyed = await cli(root, home, ['init', '--no-credentials'], 'sk-or-v1-test');
  expect(keyed.value.credentialSource).toBe('environment');
});

test('the .gitattributes line is appended to an existing file', async () => {
  const root = repository();
  writeFileSync(join(root, '.gitattributes'), '*.png binary');
  expect((await cli(root, fixture(), ['init', '--no-credentials'])).exit).toBe(0);
  expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe(
    `*.png binary\n${GITATTRIBUTES_LINE}\n`,
  );
  // A line already there, with other whitespace, is not added again.
  const other = repository();
  writeFileSync(join(other, '.gitattributes'), `  ${GITATTRIBUTES_LINE}\r\n*.md text\n`);
  expect((await cli(other, fixture(), ['init', '--no-credentials'])).exit).toBe(0);
  expect(readFileSync(join(other, '.gitattributes'), 'utf8')).toBe(
    `  ${GITATTRIBUTES_LINE}\r\n*.md text\n`,
  );
});

const root0 = process.getuid?.() === 0;
test.skipIf(process.platform === 'darwin' || root0)(
  'init --no-credentials is all or nothing',
  async () => {
    // A .gitattributes init may not read fails it after it created .agent.
    const root = repository();
    writeFileSync(join(root, '.gitattributes'), 'theirs\n');
    chmodSync(join(root, '.gitattributes'), 0o000);
    const result = await cli(root, fixture(), ['init', '--no-credentials']);
    chmodSync(join(root, '.gitattributes'), 0o644);
    expect(result.exit).toBe(1);
    expect(result.value.error.code).toBe('CONFIG_INVALID');
    // Nothing it created is left; what was there stays as it was.
    expect(existsSync(join(root, '.agent'))).toBe(false);
    expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe('theirs\n');
    const kept = repository();
    mkdirSync(join(kept, '.agent/knowledge'), { recursive: true });
    writeFileSync(join(kept, '.agent/knowledge/note.md'), '# Note\n');
    writeFileSync(join(kept, '.gitattributes'), '');
    chmodSync(join(kept, '.gitattributes'), 0o000);
    expect((await cli(kept, fixture(), ['init', '--no-credentials'])).exit).toBe(1);
    chmodSync(join(kept, '.gitattributes'), 0o644);
    expect(readdirSync(join(kept, '.agent'))).toEqual(['knowledge']);
    expect(readdirSync(join(kept, '.agent/knowledge'))).toEqual(['note.md']);
  },
);

test('init and prepare leave a symlinked or non-file .gitattributes alone, and succeed', async () => {
  for (const block of [
    (root: string) => {
      const target = join(fixture(), 'elsewhere');
      writeFileSync(target, 'theirs\n');
      symlinkSync(target, join(root, '.gitattributes'));
      return () => {
        expect(lstatSync(join(root, '.gitattributes')).isSymbolicLink()).toBe(true);
        expect(readFileSync(target, 'utf8')).toBe('theirs\n');
      };
    },
    (root: string) => {
      mkdirSync(join(root, '.gitattributes'));
      return () => expect(readdirSync(join(root, '.gitattributes'))).toEqual([]);
    },
  ]) {
    const root = repository();
    const check = block(root);
    const result = await cli(root, fixture(), ['init', '--no-credentials']);
    expect(result.exit).toBe(0);
    expect(result.stderr).toContain('.gitattributes is a symlink or not a regular file');
    expect(existsSync(join(root, '.agent/memory.json'))).toBe(true);
    check();
    // prepare (no notes: no provider call, no key) leaves it alone too.
    const prepared = await cli(root, fixture(), ['prepare']);
    expect(prepared.exit).toBe(0);
    check();
  }
});

test('init in a plain folder outside Git writes no .gitattributes or .gitkeep', async () => {
  const root = fixture();
  const result = await cli(root, fixture(), ['init', '--no-credentials']);
  expect(result.exit).toBe(0);
  expect(existsSync(join(root, '.gitattributes'))).toBe(false);
  for (const name of ['knowledge', 'decisions']) {
    expect(readdirSync(join(root, '.agent', name))).toEqual([]);
  }
  expect(readdirSync(join(root, '.agent/memory-vectors/v1'))).toEqual([]);
  // Every other command finds the folder from below it.
  mkdirSync(join(root, '.agent/knowledge/sub'));
  writeFileSync(join(root, '.agent/knowledge/sub/note.md'), '# Note\nPlain folders work.\n');
  const status = await cli(join(root, '.agent/knowledge/sub'), fixture(), ['status']);
  expect(status.exit).toBe(0);
  expect(status.value.documents).toBe(1);
  // prepare (no notes: no provider call, no key) never writes .gitattributes
  // there either.
  const empty = fixture();
  expect((await cli(empty, fixture(), ['init', '--no-credentials'])).exit).toBe(0);
  expect((await cli(empty, fixture(), ['prepare'])).exit).toBe(0);
  expect(existsSync(join(empty, '.gitattributes'))).toBe(false);
  expect(readdirSync(join(empty, '.agent/memory-vectors/v1')).length).toBe(1);
  // A plain folder without .agent/memory.json above it is still refused.
  const elsewhere = await cli(fixture(), fixture(), ['status']);
  expect(elsewhere.value.error.code).toBe('REPOSITORY_INVALID');
});

test('init creates configured source folders, with .gitkeep only in folders it created', async () => {
  const root = repository();
  mkdirSync(join(root, '.agent'));
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs/readme.md'), '# Docs\n');
  writeFileSync(
    join(root, '.agent/memory.json'),
    JSON.stringify({ project: 'p', embedding: { model: 'm/x' }, sources: ['docs', 'notes/adr'] }),
  );
  expect((await cli(root, fixture(), ['init', '--no-credentials'])).exit).toBe(0);
  expect(readdirSync(join(root, 'docs'))).toEqual(['readme.md']);
  expect(readdirSync(join(root, 'notes/adr'))).toEqual(['.gitkeep']);
  expect(existsSync(join(root, '.agent/knowledge'))).toBe(false);
  expect(existsSync(join(root, '.agent/inbox'))).toBe(true);
});

test('--no-credentials does not combine with --reset-credentials', async () => {
  const root = repository();
  for (const args of [
    ['init', '--no-credentials', '--reset-credentials'],
    ['init', '--reset-credentials', '--no-credentials'],
    ['init', '--no-credential'],
  ]) {
    const result = await cli(root, fixture(), args);
    expect(result.value.error.code).toBe('ARGUMENT_INVALID');
  }
  expect(existsSync(join(root, '.agent'))).toBe(false);
});
