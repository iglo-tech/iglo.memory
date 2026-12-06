import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { AppError } from '@/src/errors';
import { missing } from '@/src/files';

// Read only a regular final component, without following a substituted symlink.
export function readRegularFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function directory(path: string): boolean {
  return lstatSync(path).isDirectory();
}

function validHead(head: string): boolean {
  if (/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(head)) return true;
  if (!head.startsWith('ref: refs/')) return false;
  const ref = head.slice(5);
  // Git check-ref-format rules; no Git subprocess is needed at runtime.
  return (
    // oxlint-disable-next-line no-control-regex -- Git refnames must reject control bytes.
    !/[\x00-\x20\x7f~^:?*[\\]/.test(ref) &&
    !ref.includes('..') &&
    !ref.includes('@{') &&
    !ref.endsWith('.') &&
    ref
      .split('/')
      .every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
  );
}

function validateAdmin(path: string, linked: boolean): void {
  if (!directory(path)) throw new Error('invalid administrative directory');
  const head = readRegularFile(join(path, 'HEAD')).trim();
  if (!validHead(head)) {
    throw new Error('invalid HEAD');
  }
  let common = path;
  if (linked) {
    try {
      const value = readRegularFile(join(path, 'commondir')).trim();
      // oxlint-disable-next-line no-control-regex -- Administrative paths reject NUL and line breaks.
      if (!value || /[\r\n\x00]/.test(value)) throw new Error('invalid commondir');
      common = realpathSync(resolve(path, value));
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  if (!directory(join(common, 'objects')) || !directory(join(common, 'refs'))) {
    throw new Error('invalid administrative structure');
  }
}

/**
 * The Git worktree that contains `start` (a real directory), or null when no
 * folder from it up to the filesystem root has a `.git` marker. An invalid
 * marker or a bare repository on the way throws.
 */
function findWorktree(start: string): string | null {
  let current = start;
  for (;;) {
    const marker = join(current, '.git');
    let entry;
    try {
      entry = lstatSync(marker);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (entry) {
      if (entry.isDirectory()) validateAdmin(marker, false);
      else if (entry.isFile()) {
        const text = readRegularFile(marker);
        // oxlint-disable-next-line no-control-regex -- A gitfile path cannot contain a NUL byte.
        const match = /^gitdir: ([^\r\n\x00]+)\r?\n?$/.exec(text);
        if (!match?.[1]?.trim()) throw new Error('invalid gitfile');
        const target = match[1].trim();
        validateAdmin(realpathSync(isAbsolute(target) ? target : resolve(current, target)), true);
      } else throw new Error('invalid marker');
      return current;
    }
    // Do not mistake a bare repository nested in a worktree for that worktree.
    try {
      if (
        lstatSync(join(current, 'HEAD')).isFile() &&
        validHead(readRegularFile(join(current, 'HEAD')).trim()) &&
        directory(join(current, 'objects')) &&
        directory(join(current, 'refs'))
      ) {
        throw new AppError('REPOSITORY_INVALID');
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
/** The nearest folder from `start` up whose `.agent` is a folder holding `memory.json`. */
function findNotesFolder(start: string): string | null {
  let current = start;
  for (;;) {
    try {
      if (lstatSync(join(current, '.agent')).isDirectory()) {
        lstatSync(join(current, '.agent', 'memory.json'));
        return current;
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
function realDirectory(cwd: string): string {
  const current = realpathSync(cwd);
  if (!statSync(current).isDirectory()) throw new Error('cwd is not a directory');
  return current;
}

/** cwd defines the worktree; no Git executable or GIT_* environment is consulted. */
export function resolveWorktree(cwd: string): string {
  try {
    const worktree = findWorktree(realDirectory(cwd));
    if (worktree === null) throw new Error('no worktree');
    return worktree;
  } catch {
    throw new AppError('REPOSITORY_INVALID');
  }
}

/** Where a command works, and whether that folder is a Git worktree. */
export type Root = { root: string; git: boolean };
/**
 * The folder a command works in. Inside a Git worktree it is the worktree's
 * root, as `resolveWorktree` finds it. Outside any Git repository (a plain
 * notes folder) it is, for `init`, `cwd` itself, and for every other command
 * the nearest folder from `cwd` up that holds `.agent/memory.json`. A bare
 * repository or an invalid `.git` marker is REPOSITORY_INVALID, as is a plain
 * folder with no `.agent/memory.json` above it.
 */
export function resolveRoot(cwd: string, command: 'init' | 'use'): Root {
  try {
    const start = realDirectory(cwd);
    const worktree = findWorktree(start);
    if (worktree !== null) return { root: worktree, git: true };
    const folder = command === 'init' ? start : findNotesFolder(start);
    if (folder === null) throw new Error('no notes folder');
    return { root: folder, git: false };
  } catch {
    throw new AppError('REPOSITORY_INVALID');
  }
}
