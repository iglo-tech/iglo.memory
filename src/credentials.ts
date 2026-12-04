import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AppError, describeError } from '@/src/errors';
import { atomicWrite, checkAncestors, directory, exists, readBytes, record } from '@/src/files';

export type Credential = {
  key: string;
  source: 'environment' | 'saved' | 'entered';
  /** Physical path of the saved file that supplied the key. */
  path?: string;
};
const APP = 'iglo.memory';
// Read-only fallback for keys saved before the CLI was renamed; never written.
const LEGACY_APP = 'iglo.mem';
function secure(path: string, kind: 'file' | 'directory', name = APP) {
  const s = lstatSync(path);
  // A concurrent atomic replacement can unlink the inode returned by lstat (nlink 0).
  if (
    (kind === 'file' ? !s.isFile() || s.nlink > 1 : !s.isDirectory()) ||
    (s.mode & 0o077) !== 0 ||
    (process.getuid && s.uid !== process.getuid())
  )
    throw invalid(name);
}
const invalid = (name: string) =>
  new AppError('CREDENTIALS_INVALID', { location: name === APP ? 'current' : 'legacy' });
function location(home: string, create: boolean, name = APP): string {
  try {
    checkAncestors(home);
    const physical = realpathSync(home);
    const config = join(physical, '.config');
    const app = join(config, name);
    checkAncestors(app);
    for (let part = app; ; part = dirname(part)) {
      if (exists(join(part, '.git'))) throw invalid(name);
      if (dirname(part) === part) break;
    }
    if (create) {
      if (!exists(config)) mkdirSync(config, { mode: 0o700 });
      directory(config);
      if (!exists(app)) mkdirSync(app, { mode: 0o700 });
    }
    if (exists(app)) secure(app, 'directory', name);
    const file = join(app, 'credentials.json');
    if (exists(file)) secure(file, 'file', name);
    return file;
  } catch {
    throw invalid(name);
  }
}
export function resolveCredential(
  home = homedir(),
  environment = process.env.OPENROUTER_API_KEY,
): Credential | undefined {
  const override = environment?.trim();
  if (override) return { key: override, source: 'environment' };
  // The new location wins. The legacy file is consulted, with the same checks,
  // only when the new file is absent; an unsafe legacy file is an error.
  for (const name of [APP, LEGACY_APP]) {
    const path = location(home, false, name);
    if (exists(path)) return { key: readSaved(path, name), source: 'saved', path };
  }
  return undefined;
}
function readSaved(path: string, name = APP): string {
  try {
    const value: unknown = JSON.parse(readBytes(path).toString('utf8'));
    if (
      !record(value) ||
      !record(value.openrouter) ||
      typeof value.openrouter.apiKey !== 'string' ||
      !value.openrouter.apiKey.trim()
    )
      throw new Error();
    return value.openrouter.apiKey.trim();
  } catch {
    throw invalid(name);
  }
}
export function requireCredential(): string {
  const credential = resolveCredential();
  if (!credential) throw new AppError('API_KEY_MISSING');
  return credential.key;
}
const credentialBytes = (key: string) =>
  JSON.stringify({ openrouter: { apiKey: key.trim() } }) + '\n';
export function saveCredential(key: string, home = homedir()): void {
  const path = location(home, true);
  try {
    atomicWrite(path, credentialBytes(key), 0o600);
  } catch {
    throw new AppError('CREDENTIALS_SAVE_FAILED');
  }
}
/**
 * Copies a key read from the legacy location to the new one, only if the new
 * file still does not exist. The file is created in place, exclusively and
 * owner-only, so a key saved meanwhile is never replaced and the file never
 * has a second link. If writing fails the partial file is removed; a process
 * killed mid-write can leave a short file behind, which fails as
 * CREDENTIALS_INVALID (location `current`) until deleted. The legacy file is
 * left as it is. Returns whether this call created the new file.
 */
function migrateCredential(key: string, home: string): boolean {
  const path = location(home, true);
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false;
    throw new AppError('CREDENTIALS_SAVE_FAILED');
  }
  try {
    try {
      writeFileSync(fd, credentialBytes(key));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    try {
      unlinkSync(path);
    } catch {
      /* Already gone. */
    }
    throw new AppError('CREDENTIALS_SAVE_FAILED');
  }
  return true;
}
/**
 * A rejected key, with where it came from (`keySource`), so the action names
 * the right fix: OPENROUTER_API_KEY or the saved file. Other errors pass.
 */
export function nameRejectedKey(error: unknown, source = () => credentialStatus().source): unknown {
  if (!(error instanceof AppError) || error.code !== 'API_KEY_REJECTED') return error;
  const keySource = source();
  return keySource === 'environment' || keySource === 'saved' || keySource === 'legacy'
    ? new AppError(error.code, { ...error.details, keySource })
    : error;
}
/**
 * Where a key would come from, for `status`; never the key itself. `invalid`
 * carries the error code an operation needing the key would fail with.
 */
export function credentialStatus(
  home = homedir(),
  environment = process.env.OPENROUTER_API_KEY,
):
  | { source: 'environment' | 'saved' | 'legacy' | 'missing' }
  | { source: 'invalid'; code: string; location?: 'current' | 'legacy' } {
  try {
    const credential = resolveCredential(home, environment);
    if (!credential) return { source: 'missing' };
    if (credential.source !== 'saved') return { source: 'environment' };
    return { source: credential.path === location(home, false) ? 'saved' : 'legacy' };
  } catch (error) {
    const { code, location } = describeError(error);
    return { source: 'invalid', code, ...(location ? { location } : {}) };
  }
}
function legacyPath(home: string): string | undefined {
  try {
    const path = join(realpathSync(home), '.config', LEGACY_APP, 'credentials.json');
    return exists(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

async function hiddenEntry(): Promise<string> {
  const input = process.stdin;
  const wasRaw = input.isRaw;
  return new Promise<string>((resolve, reject) => {
    let value = '';
    let finished = false;
    const finish = (key?: string) => {
      if (finished) return;
      finished = true;
      input.removeListener('data', data);
      input.removeListener('end', cancel);
      input.removeListener('error', cancel);
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
        process.removeListener(signal, cancel);
      input.setRawMode(wasRaw ?? false);
      input.pause();
      process.stderr.write('\n');
      if (key === undefined) reject(new AppError('SETUP_CANCELLED'));
      else resolve(key);
    };
    const cancel = () => finish();
    const data = (chunk: Buffer | string) => {
      for (const c of chunk.toString()) {
        if (finished) break;
        if (c === '\x03' || c === '\x04') {
          cancel();
          break;
        }
        if (c === '\r' || c === '\n') {
          if (value.trim()) {
            finish(value.trim());
            break;
          }
          process.stderr.write('\nEnter a non-empty API key: ');
          value = '';
        } else if (c === '\x7f' || c === '\b') value = Array.from(value).slice(0, -1).join('');
        else if (c >= ' ' && c !== '\x1b') value += c;
      }
    };
    input.setEncoding('utf8');
    input.on('data', data);
    input.once('end', cancel);
    input.once('error', cancel);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, cancel);
    input.setRawMode(true);
    input.resume();
  });
}
export async function setupCredentials(reset: boolean): Promise<{
  credentialSource: Credential['source'];
  credentialsSaved: boolean;
  credentialsMigrated: boolean;
}> {
  if (reset && (!process.stdin.isTTY || !process.stderr.isTTY))
    throw new AppError('SETUP_REQUIRES_TTY');
  if (!reset) {
    const current = resolveCredential();
    if (current) {
      if (current.source === 'environment')
        process.stderr.write(
          'Using OPENROUTER_API_KEY; it has not been saved for other processes.\n',
        );
      else {
        const target = location(homedir(), false);
        if (current.path !== target) {
          // A key at the legacy location passed every check the new one
          // gets; copy it so the new location is used from now on.
          const migrated = migrateCredential(current.key, homedir());
          process.stderr.write(
            migrated
              ? `Copied the key from legacy location ${current.path} to ${target}; it is used from now on.\n${current.path} is no longer read; delete it once no older iglo.mem binary needs it.\n`
              : `A key was saved to ${target} meanwhile; it is used from now on.\n`,
          );
          return {
            credentialSource: current.source,
            credentialsSaved: migrated,
            credentialsMigrated: migrated,
          };
        }
        process.stderr.write(`Using the saved key from ${target}.\n`);
      }
      return {
        credentialSource: current.source,
        credentialsSaved: false,
        credentialsMigrated: false,
      };
    }
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new AppError('API_KEY_MISSING');
  // Validate before prompting, but only create storage after a key is entered.
  const path = location(homedir(), false);
  process.stderr.write(
    `Create a key at https://openrouter.ai/settings/keys\nSaved as plaintext at ${path}, private to your OS user and shared across repositories.\nInput is hidden. Ctrl-C cancels.\nOpenRouter API key: `,
  );
  const key = await hiddenEntry();
  saveCredential(key);
  const legacy = legacyPath(homedir());
  if (legacy)
    process.stderr.write(`${legacy} is no longer read; delete it once no older binary needs it.\n`);
  if (reset)
    process.stderr.write(
      'Credentials replaced. OPENROUTER_API_KEY still takes precedence when set.\n',
    );
  return { credentialSource: 'entered', credentialsSaved: true, credentialsMigrated: false };
}
