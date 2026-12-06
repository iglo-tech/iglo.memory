import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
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

test.skipIf(process.platform === 'darwin')('init --no-credentials is all or nothing', async () => {
  for (const block of [
    // A symlinked .gitattributes is never followed.
    (root: string) => {
      const target = join(fixture(), 'elsewhere');
      writeFileSync(target, 'theirs\n');
      symlinkSync(target, join(root, '.gitattributes'));
      return () => expect(readFileSync(target, 'utf8')).toBe('theirs\n');
    },
    // A folder named .gitattributes.
    (root: string) => {
      mkdirSync(join(root, '.gitattributes'));
      return () => expect(readdirSync(join(root, '.gitattributes'))).toEqual([]);
    },
  ]) {
    const root = repository();
    const check = block(root);
    const result = await cli(root, fixture(), ['init', '--no-credentials']);
    expect(result.exit).toBe(1);
    expect(result.value.error.code).toBe('CONFIG_INVALID');
    // Nothing it created is left.
    expect(existsSync(join(root, '.agent'))).toBe(false);
    check();
  }
  // What was there before stays as it was.
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  writeFileSync(join(root, '.agent/knowledge/note.md'), '# Note\n');
  mkdirSync(join(root, '.gitattributes'));
  expect((await cli(root, fixture(), ['init', '--no-credentials'])).exit).toBe(1);
  expect(readdirSync(join(root, '.agent'))).toEqual(['knowledge']);
  expect(readdirSync(join(root, '.agent/knowledge'))).toEqual(['note.md']);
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
