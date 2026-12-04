import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { saveCredential, resolveCredential } from '@/src/credentials';
import { errorResponse } from '@/src/errors';
import { cleanup, cli, fixture, repository } from '@/test/helpers';
afterEach(cleanup);
const LEGACY = '.config/iglo.mem/credentials.json';
const CURRENT = '.config/iglo.memory/credentials.json';
function legacy(home: string, key = 'legacy-dummy') {
  mkdirSync(join(home, '.config/iglo.mem'), { recursive: true, mode: 0o700 });
  const path = join(home, LEGACY);
  writeFileSync(path, JSON.stringify({ openrouter: { apiKey: key } }) + '\n', { mode: 0o600 });
  return path;
}

test('shared saved credentials, override precedence and explicit replacement', () => {
  const home = fixture();
  saveCredential(' first-dummy ', home);
  const path = join(home, '.config/iglo.memory/credentials.json');
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(home, '.config/iglo.memory')).mode & 0o777).toBe(0o700);
  expect(resolveCredential(home, '')).toEqual({
    source: 'saved',
    key: 'first-dummy',
    path: realpathSync(path),
  });
  expect(resolveCredential(home, ' override-dummy ')).toEqual({
    source: 'environment',
    key: 'override-dummy',
  });
  expect(readFileSync(path, 'utf8')).toContain('first-dummy');
  saveCredential('second-dummy', home);
  expect(resolveCredential(home, '')?.key).toBe('second-dummy');
  chmodSync(path, 0o644);
  expect(() => resolveCredential(home, '')).toThrow('Saved credentials');
  expect(resolveCredential(home, 'override-dummy')?.source).toBe('environment');
  expect(() => saveCredential('third-dummy', home)).toThrow();
  expect(readFileSync(path, 'utf8')).toContain('second-dummy');
});

test('reject repository-contained storage and symlinks; reset may replace malformed safe contents', () => {
  const home = repository();
  expect(() => saveCredential('dummy', home)).toThrow();
  const safe = fixture();
  mkdirSync(join(safe, '.config'));
  symlinkSync(fixture(), join(safe, '.config/iglo.memory'));
  expect(() => saveCredential('dummy', safe)).toThrow();
  const other = fixture();
  saveCredential('dummy', other);
  const path = join(other, '.config/iglo.memory/credentials.json');
  writeFileSync(path, '{');
  expect(() => resolveCredential(other, '')).toThrow();
  saveCredential('replacement', other);
  expect(resolveCredential(other, '')?.key).toBe('replacement');
});

test('real init JSON, saved reuse across repositories, preservation and noninteractive failure', async () => {
  const home = fixture();
  const first = repository();
  const second = repository();
  const missing = await cli(first, home, ['init']);
  expect(missing.exit).toBe(1);
  expect(missing.value.error.code).toBe('API_KEY_MISSING');
  const path = join(first, '.agent/memory.json');
  const config = readFileSync(path, 'utf8');
  const env = await cli(first, home, ['init'], 'dummy-override');
  expect(env.exit).toBe(0);
  expect(env.value.credentialSource).toBe('environment');
  expect(env.value.credentialsSaved).toBe(false);
  expect(env.stdout + env.stderr).not.toContain('dummy-override');
  expect(readFileSync(path, 'utf8')).toBe(config);
  saveCredential('shared-dummy', home);
  for (const root of [first, second]) {
    const result = await cli(root, home, ['init']);
    expect(result.exit).toBe(0);
    expect(result.value.credentialSource).toBe('saved');
    expect(result.stdout + result.stderr).not.toContain('shared-dummy');
  }
  const reset = await cli(first, home, ['init', '--reset-credentials'], 'override');
  expect(reset.exit).toBe(1);
  expect(reset.value.error.code).toBe('SETUP_REQUIRES_TTY');
  expect(resolveCredential(home, '')?.key).toBe('shared-dummy');
  writeFileSync(join(first, '.env'), 'OPENROUTER_API_KEY=repository-dummy');
  writeFileSync(join(first, 'bunfig.toml'), 'preload=["./evil.ts"]');
  writeFileSync(join(first, 'evil.ts'), 'throw new Error("PRELOAD_EXECUTED")');
  const isolated = await cli(first, home, ['init']);
  expect(isolated.exit).toBe(0);
  expect(isolated.value.credentialSource).toBe('saved');
  expect(isolated.stdout + isolated.stderr).not.toContain('PRELOAD_EXECUTED');
});

test('concurrent successful saves leave one complete value and last completed save wins', async () => {
  const home = fixture();
  saveCredential('initial', home);
  const trusted = join(home, 'trusted.toml');
  writeFileSync(trusted, '');
  const start = (key: string) =>
    Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        `--config=${trusted}`,
        `--tsconfig-override=${resolve('tsconfig.json')}`,
        '-e',
        `import {saveCredential} from '@/src/credentials';for(let i=0;i<500;i++)saveCredential(${JSON.stringify(key)},${JSON.stringify(home)});`,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
  const children = [start('dummy-A'), start('dummy-B'), start('dummy-A'), start('dummy-B')];
  const exits = await Promise.all(children.map((child) => child.exited));
  expect(exits).toEqual([0, 0, 0, 0]);
  expect(['dummy-A', 'dummy-B']).toContain(resolveCredential(home, '')!.key);
  saveCredential('final-dummy', home);
  expect(resolveCredential(home, '')?.key).toBe('final-dummy');
});

test('ordinary dotfiles repositories below home reject saved credential reads and writes', async () => {
  for (const relative of ['.config', '.config/iglo.memory']) {
    for (const gitfile of [false, true]) {
      const home = fixture();
      saveCredential('existing-dummy', home);
      const repo = join(home, relative);
      const marker = join(repo, '.git');
      if (gitfile) writeFileSync(marker, 'gitdir: /fixture/administration\n');
      else {
        mkdirSync(join(marker, 'objects'), { recursive: true });
        mkdirSync(join(marker, 'refs'));
        writeFileSync(join(marker, 'HEAD'), 'ref: refs/heads/main\n');
      }
      const file = join(home, '.config/iglo.memory/credentials.json');
      const old = readFileSync(file);
      expect(() => resolveCredential(home, '')).toThrow('Saved credentials');
      expect(() => saveCredential('replacement-dummy', home)).toThrow('Saved credentials');
      expect(readFileSync(file)).toEqual(old);
      const result = await cli(repository(), home, ['init']);
      expect(result.exit).toBe(1);
      expect(result.value.error.code).toBe('CREDENTIALS_INVALID');
      expect(readFileSync(file)).toEqual(old);
      expect(resolveCredential(home, 'override-dummy')?.source).toBe('environment');
    }
  }
});

test('hard-linked credential files are rejected without replacing either link', () => {
  const home = fixture();
  saveCredential('dummy', home);
  const path = join(home, '.config/iglo.memory/credentials.json');
  const alias = join(home, 'alias');
  linkSync(path, alias);
  const original = readFileSync(path);
  expect(() => resolveCredential(home, '')).toThrow('Saved credentials');
  expect(() => saveCredential('replacement', home)).toThrow('Saved credentials');
  expect(readFileSync(path)).toEqual(original);
  expect(readFileSync(alias)).toEqual(original);
});

test('legacy credentials are read only when the new file is absent and are never written', () => {
  const home = fixture();
  const old = legacy(home);
  const bytes = readFileSync(old);
  expect(resolveCredential(home, '')).toEqual({
    source: 'saved',
    key: 'legacy-dummy',
    path: realpathSync(old),
  });
  expect(resolveCredential(home, ' override-dummy ')).toEqual({
    source: 'environment',
    key: 'override-dummy',
  });
  // An empty new directory does not hide the legacy file.
  mkdirSync(join(home, '.config/iglo.memory'), { mode: 0o700 });
  expect(resolveCredential(home, '')?.key).toBe('legacy-dummy');
  saveCredential('new-dummy', home);
  const current = join(home, CURRENT);
  expect(statSync(current).mode & 0o777).toBe(0o600);
  expect(readFileSync(old)).toEqual(bytes);
  expect(resolveCredential(home, '')).toEqual({
    source: 'saved',
    key: 'new-dummy',
    path: realpathSync(current),
  });
  // The new file wins; the legacy file is no longer consulted.
  chmodSync(old, 0o644);
  expect(resolveCredential(home, '')?.key).toBe('new-dummy');
  expect(resolveCredential(home, 'override-dummy')?.source).toBe('environment');
  // An invalid new location fails closed instead of falling back.
  chmodSync(old, 0o600);
  chmodSync(current, 0o644);
  expect(() => resolveCredential(home, '')).toThrow('Saved credentials');
});

test('unsafe legacy credentials fail as CREDENTIALS_INVALID when the new file is absent', async () => {
  const cases: Record<string, (home: string, path: string) => void> = {
    'readable file': (_, path) => chmodSync(path, 0o644),
    'shared directory': (home) => chmodSync(join(home, '.config/iglo.mem'), 0o755),
    'malformed contents': (_, path) => writeFileSync(path, '{'),
    'hard link': (home, path) => linkSync(path, join(home, 'alias')),
    'symlinked file': (home, path) => {
      const target = join(fixture(), 'credentials.json');
      writeFileSync(target, readFileSync(path), { mode: 0o600 });
      rmSync(path);
      symlinkSync(target, path);
    },
    'symlinked directory': (home) => {
      const target = fixture();
      chmodSync(target, 0o700);
      legacy(target);
      rmSync(join(home, '.config/iglo.mem'), { recursive: true });
      symlinkSync(join(target, '.config/iglo.mem'), join(home, '.config/iglo.mem'));
    },
    'repository directory': (home) =>
      writeFileSync(join(home, '.config/iglo.mem/.git'), 'gitdir: /fixture/administration\n'),
    'repository ancestor': (home) => {
      const marker = join(home, '.config/.git');
      mkdirSync(join(marker, 'objects'), { recursive: true });
      mkdirSync(join(marker, 'refs'));
      writeFileSync(join(marker, 'HEAD'), 'ref: refs/heads/main\n');
    },
  };
  for (const [name, corrupt] of Object.entries(cases)) {
    const home = fixture();
    corrupt(home, legacy(home));
    expect(() => resolveCredential(home, ''), name).toThrow('Saved credentials');
    expect(resolveCredential(home, 'override-dummy')?.source, name).toBe('environment');
    expect(existsSync(join(home, '.config/iglo.memory')), name).toBe(false);
  }
  const home = fixture();
  chmodSync(legacy(home), 0o640);
  const result = await cli(repository(), home, ['init']);
  expect(result.exit).toBe(1);
  expect(result.value.error.code).toBe('CREDENTIALS_INVALID');
  // An unsafe legacy path without a credentials file still fails closed; the
  // message points at reset, which never reads the legacy location.
  const files: Record<string, (home: string) => void> = {
    'shared empty directory': (home) =>
      mkdirSync(join(home, '.config/iglo.mem'), { recursive: true, mode: 0o755 }),
    'regular file': (home) => {
      mkdirSync(join(home, '.config'), { mode: 0o700 });
      writeFileSync(join(home, '.config/iglo.mem'), '');
    },
  };
  for (const [name, corrupt] of Object.entries(files)) {
    const home = fixture();
    corrupt(home);
    chmodSync(join(home, '.config/iglo.mem'), 0o755);
    expect(() => resolveCredential(home, ''), name).toThrow('init --reset-credentials');
  }
});

test('init reports the saved key location and reuses legacy credentials without prompting', async () => {
  const home = fixture();
  legacy(home, 'legacy-secret-dummy');
  const root = repository();
  const legacyBytes = readFileSync(join(home, LEGACY));
  // Without init, prepare and search read the legacy key in place: nothing is written.
  expect(resolveCredential(home, '')?.key).toBe('legacy-secret-dummy');
  expect(existsSync(join(home, '.config/iglo.memory'))).toBe(false);
  const old = await cli(root, home, ['init']);
  expect(old.exit).toBe(0);
  expect(old.value).toMatchObject({
    credentialSource: 'saved',
    credentialsSaved: true,
    credentialsMigrated: true,
  });
  expect(old.stderr).toContain(
    `Copied the key from legacy location ${realpathSync(join(home, LEGACY))} to ${realpathSync(home)}/${CURRENT}`,
  );
  expect(old.stdout + old.stderr).not.toContain('legacy-secret-dummy');
  // The copy is owner-only, the legacy file is untouched, and the new file wins.
  const copied = join(home, CURRENT);
  expect(statSync(copied).mode & 0o777).toBe(0o600);
  expect(statSync(join(home, '.config/iglo.memory')).mode & 0o777).toBe(0o700);
  expect(readFileSync(join(home, LEGACY))).toEqual(legacyBytes);
  expect(resolveCredential(home, '')).toMatchObject({
    key: 'legacy-secret-dummy',
    path: realpathSync(copied),
  });
  expect(readdirSync(join(home, '.config/iglo.memory'))).toEqual(['credentials.json']);
  // Created in place: one link, so a concurrent reader never sees nlink 2.
  expect(statSync(copied).nlink).toBe(1);
  // A second init uses the new file and copies nothing.
  const again = await cli(root, home, ['init']);
  expect(again.value).toMatchObject({ credentialsSaved: false, credentialsMigrated: false });
  expect(again.stderr).not.toContain('legacy');
  saveCredential('current-secret-dummy', home);
  const current = await cli(root, home, ['init']);
  expect(current.exit).toBe(0);
  expect(current.value.credentialSource).toBe('saved');
  expect(current.stderr).toContain(
    `Using the saved key from ${realpathSync(join(home, CURRENT))}.`,
  );
  expect(current.stderr).not.toContain('legacy');
  expect(current.stdout + current.stderr).not.toContain('secret-dummy');
  const env = await cli(root, home, ['init'], 'environment-dummy');
  expect(env.value.credentialSource).toBe('environment');
});

test('an init killed while copying a legacy key fails clearly and recovers on the next init', async () => {
  const home = fixture();
  legacy(home, 'legacy-secret-dummy');
  // The state a kill between creating and writing the new file leaves behind.
  const dir = join(home, '.config/iglo.memory');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(home, CURRENT), '', { mode: 0o600 });
  let failure: unknown;
  try {
    resolveCredential(home, '');
  } catch (error) {
    failure = error;
  }
  const described = errorResponse(failure).error;
  expect(described).toMatchObject({ code: 'CREDENTIALS_INVALID', location: 'current' });
  expect(described.action).toContain('delete ~/.config/iglo.memory/credentials.json');
  const root = repository();
  const stuck = await cli(root, home, ['init']);
  expect(stuck.value.error).toMatchObject({ code: 'CREDENTIALS_INVALID', location: 'current' });
  rmSync(join(home, CURRENT));
  const recovered = await cli(root, home, ['init']);
  expect(recovered.value).toMatchObject({ credentialsMigrated: true });
  expect(resolveCredential(home, '')?.key).toBe('legacy-secret-dummy');
  expect(recovered.stdout + recovered.stderr).not.toContain('legacy-secret-dummy');
});
