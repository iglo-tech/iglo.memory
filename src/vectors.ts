import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';
import { endianness } from 'node:os';
import { DEFAULT_MODEL } from '@/src/config';
import { CHUNKER, sha256 } from '@/src/chunks';
import { AppError } from '@/src/errors';
import { atomicWrite, directory, missing, readBytes } from '@/src/files';
import { checkedNorm, floatBytes, profileFor, type Profile } from '@/src/store';

/**
 * The committed vector store (docs/decisions.md, "Committed vectors, built in
 * memory"). Every vector is one file named by its content:
 *
 *     .agent/memory-vectors/v1/<profileShort>/<key[0:2]>/<key>.<vh8>.f32
 *
 * `key` is the digest of the embedding profile, the chunker and the passage's
 * `chunkHash` (`vectorKey`); `profileShort` the first 12 hex digits of the
 * profile digest, so another model, dimension count, chunker or tokenizer
 * starts its own subtree; `vh8` the first 8 hex digits of the SHA-256 of the
 * file's bytes, which are the vector as float32 little-endian values. Two
 * branches that embed the same passage add two names, never one name twice, so
 * Git merges them without a conflict; readers take the lexicographically first
 * valid file. Beside the vectors, `<key>.skip` records a passage the provider
 * cannot embed (`SkipReason`), and a file in `roots/` (`markerName`) that a
 * source root held notes when the store was last prepared.
 */
export const LAYOUT = 'v1';
export const VECTORS_DIRECTORY = '.agent/memory-vectors';
/** The `.gitattributes` line `init` and `prepare` add: vector files are binary. */
export const GITATTRIBUTES_LINE = '.agent/memory-vectors/** binary -diff';
export type SkipReason = 'input_too_large' | 'provider_rejected';
const SKIP_REASONS: readonly SkipReason[] = ['input_too_large', 'provider_rejected'];

const VECTOR_FILE = /^([a-f0-9]{64})\.([a-f0-9]{8})\.f32$/;
const SKIP_FILE = /^([a-f0-9]{64})\.skip$/;
const BUCKET = /^[a-f0-9]{2}$/;
const PROFILE_DIRECTORY = /^[a-f0-9]{12}$/;
const TEMPORARY = /^\.iglo-[0-9a-f-]{36}\.tmp$/;
const littleEndian = endianness() === 'LE';

export const layoutPath = (root: string) => join(root, VECTORS_DIRECTORY, LAYOUT);
/**
 * The profile vectors are stored under. Its dimension count is the one asked of
 * the provider, not the one it returned: 4096 for the default model, otherwise
 * none (the model's own), so the path never depends on a vector read from it.
 * The length of other models' vectors is inferred from the files.
 */
export const activeProfile = (model: string): Profile =>
  profileFor(model, model === DEFAULT_MODEL ? 4096 : null);
export const profileShort = (profile: Profile) =>
  profile.profile.slice('sha256:'.length, 'sha256:'.length + 12);
/** The 64-hex key of a passage's or item's vector under `profile`. */
export const vectorKey = (profile: Profile, chunkHash: string) =>
  sha256(JSON.stringify([profile.profile, CHUNKER, chunkHash]));
const relative = (profile: Profile, ...parts: string[]) =>
  [VECTORS_DIRECTORY, LAYOUT, profileShort(profile), ...parts].join('/');

function invalidDirectory(path: string): never {
  throw new AppError('INDEX_INVALID', {
    reason: 'not_directory',
    files: [{ path, reason: 'not_directory' }],
  });
}
/**
 * The names in the folder at `path`, which must be a real folder (it is opened
 * without following a symlink); null when it is missing.
 */
function list(path: string, shown: string): string[] | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    if (missing(error)) return null;
    invalidDirectory(shown);
  }
  try {
    if (!fstatSync(fd).isDirectory()) invalidDirectory(shown);
    return readdirSync(path);
  } catch (error) {
    if (error instanceof AppError) throw error;
    // Removed since it was opened (search reads while gc may delete): absent.
    if (missing(error)) return null;
    invalidDirectory(shown);
  } finally {
    closeSync(fd);
  }
}
/** The profile's folder when it and every folder above it up to `.agent` is real; null when missing. */
function profileFolder(root: string, profile: Profile): string | null {
  const parts = ['.agent', 'memory-vectors', LAYOUT, profileShort(profile)];
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    if (list(path, parts.slice(0, index + 1).join('/')) === null) return null;
  }
  return path;
}

/** A validated vector: the values (float32, host order) and their norm. */
export type StoredVector = { values: Float32Array; norm: number };
/**
 * Reads one vector file. Null when it is not valid: a symlink or not a regular
 * file, its bytes do not match `vh8`, their length is not a nonzero multiple
 * of 4 or not `dimensions` values when the profile fixes them, or a value is
 * not finite or all are zero. Undefined when it vanished or cannot be read.
 */
function readVectorFile(
  path: string,
  vh8: string,
  dimensions: number | null,
): StoredVector | null | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return linked(error) ? null : undefined;
  }
  let values: Float32Array;
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size === 0 ||
      stat.size % 4 ||
      (dimensions !== null && stat.size !== dimensions * 4)
    )
      return null;
    values = new Float32Array(stat.size / 4);
    const bytes = new Uint8Array(values.buffer);
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!read) return null;
      offset += read;
    }
    if (sha256(bytes).slice(0, 8) !== vh8) return null;
    if (!littleEndian) {
      const view = new DataView(bytes.slice().buffer);
      for (let i = 0; i < values.length; i++) values[i] = view.getFloat32(i * 4, true);
    }
  } catch (error) {
    // A read error says nothing about the bytes: skip the file, never delete it.
    return error instanceof Error && 'code' in error ? undefined : null;
  } finally {
    closeSync(fd);
  }
  try {
    return { values, norm: checkedNorm(values) };
  } catch {
    return null;
  }
}
function readSkip(path: string): SkipReason | null | undefined {
  try {
    const text = readBytes(path).toString('utf8');
    return SKIP_REASONS.find((reason) => text === reason + '\n') ?? null;
  } catch (error) {
    return linked(error) || !(error instanceof Error && 'code' in error) ? null : undefined;
  }
}
/**
 * Whether an open with O_NOFOLLOW failed because the path is a symlink or a
 * special file (socket, device): the file is invalid. Any other failure (vanished, permission, I/O) says nothing
 * about the content, so the file is skipped as if absent and never deleted.
 */
function linked(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    ['ELOOP', 'EMLINK', 'EFTYPE', 'ENXIO', 'EOPNOTSUPP'].includes(error.code as string)
  );
}

export type VectorStore = {
  /** The winning vector of each key that has a valid file. */
  vectors: Map<string, StoredVector>;
  /** Keys with a valid `.skip` marker. */
  skips: Map<string, SkipReason>;
  /** Repository-relative paths of invalid files of the keys asked for. */
  invalid: string[];
  /** Repository-relative paths of valid files that lost to another of their key. */
  duplicates: string[];
  /**
   * Files skipped because they vanished or could not be read (not invalid):
   * the next read may differ, so the derived index cache does not save it.
   */
  unreadable: number;
  /** The vector length: fixed by the profile, else that of the valid files. */
  dimensions: number | null;
};
/** Options of `readStore`, for tests. */
export type ReadOptions = {
  /** Called with a bucket's name right after it is listed, before its files are read. */
  listed?: (bucket: string) => void;
};
/**
 * Reads the stored vectors and skip markers of `keys`, listing only the
 * buckets they fall in. Each file is checked in name order (see
 * `readVectorFile`); invalid ones are reported, and the first valid one of a
 * key wins. Two valid files of different lengths, possible only when the
 * profile does not fix the length, fail with INDEX_INVALID naming both. It
 * takes no lock: a file or folder that vanishes while it reads (`gc` deleted
 * it) reads as absent, never as invalid.
 */
export function readStore(
  root: string,
  profile: Profile,
  keys: Iterable<string>,
  options: ReadOptions = {},
): VectorStore {
  const store: VectorStore = {
    vectors: new Map(),
    skips: new Map(),
    invalid: [],
    duplicates: [],
    unreadable: 0,
    dimensions: profile.dimensions,
  };
  const folder = profileFolder(root, profile);
  if (!folder) return store;
  const buckets = Map.groupBy(new Set(keys), (key) => key.slice(0, 2));
  let first: string | undefined;
  for (const [bucket, wanted] of [...buckets].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const names = list(join(folder, bucket), relative(profile, bucket));
    if (!names) continue;
    options.listed?.(bucket);
    const keySet = new Set(wanted);
    const files = new Map<string, string[]>();
    // In name order, not the folder's listing order, so that every copy of
    // the store reports the same `invalid` list in the same order.
    for (const name of names.sort()) {
      const key = name.slice(0, 64);
      if (!keySet.has(key) || !(VECTOR_FILE.test(name) || SKIP_FILE.test(name))) continue;
      const known = files.get(key);
      if (known) known.push(name);
      else files.set(key, [name]);
    }
    for (const [key, found] of files) {
      for (const name of found.sort()) {
        const path = join(folder, bucket, name);
        const shown = relative(profile, bucket, name);
        if (name.endsWith('.skip')) {
          const reason = readSkip(path);
          if (reason) store.skips.set(key, reason);
          else if (reason === null) store.invalid.push(shown);
          else store.unreadable++;
          continue;
        }
        const vector = readVectorFile(path, name.slice(65, 73), profile.dimensions);
        if (vector === undefined) {
          store.unreadable++;
          continue;
        }
        if (vector === null) {
          store.invalid.push(shown);
          continue;
        }
        if (store.dimensions === null) {
          store.dimensions = vector.values.length;
          first = shown;
        } else if (vector.values.length !== store.dimensions)
          throw new AppError('INDEX_INVALID', {
            reason: 'dimension_mismatch',
            files: [first!, shown].map((path) => ({ path, reason: 'dimension_mismatch' })),
          });
        if (store.vectors.has(key)) store.duplicates.push(shown);
        else store.vectors.set(key, vector);
      }
    }
  }
  return store;
}

/**
 * Every vector file and skip marker in the profile's buckets, as
 * `<bucket>/<name>` with the file's own status (never following a symlink),
 * buckets and names in byte order; null when the profile folder is missing.
 * Read without the lock, for the derived index cache (src/index-cache.ts):
 * any folder that is not a real folder throws.
 */
export function storeFiles(
  root: string,
  profile: Profile,
): { name: string; stat: BigIntStats }[] | null {
  const folder = profileFolder(root, profile);
  if (!folder) return null;
  const files: { name: string; stat: BigIntStats }[] = [];
  for (const bucket of readdirSync(folder)
    .filter((name) => BUCKET.test(name))
    .sort()) {
    const path = join(folder, bucket);
    if (!lstatSync(path).isDirectory()) throw new Error('Invalid bucket');
    for (const name of readdirSync(path).sort())
      if (VECTOR_FILE.test(name) || SKIP_FILE.test(name))
        files.push({
          name: `${bucket}/${name}`,
          stat: lstatSync(join(path, name), { bigint: true }),
        });
  }
  return files;
}

/** Creates the profile's folder (and those above it); INDEX_WRITE_FAILED if it cannot. */
export function ensureProfile(root: string, profile: Profile): string {
  try {
    directory(join(root, '.agent'));
    let path = root;
    for (const part of ['.agent', 'memory-vectors', LAYOUT, profileShort(profile)]) {
      path = join(path, part);
      directory(path, true);
    }
    return path;
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
}
function bucketFor(root: string, profile: Profile, key: string): string {
  const path = join(ensureProfile(root, profile), key.slice(0, 2));
  try {
    directory(path, true);
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
  return path;
}
/**
 * Writes one vector (temporary file, then rename) and reads it back. Returns
 * its file name. A file of that name already holds the same bytes.
 */
export function writeVector(
  root: string,
  profile: Profile,
  key: string,
  vector: ArrayLike<number>,
): string {
  const values = Float32Array.from(vector);
  const bytes = floatBytes(values);
  const vh8 = sha256(bytes).slice(0, 8);
  const name = `${key}.${vh8}.f32`;
  const path = join(bucketFor(root, profile, key), name);
  try {
    atomicWrite(path, bytes);
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
  const check = readVectorFile(path, vh8, profile.dimensions);
  if (!check || check.values.length !== values.length) throw new AppError('INDEX_WRITE_FAILED');
  return name;
}
export function writeSkip(root: string, profile: Profile, key: string, reason: SkipReason) {
  try {
    atomicWrite(join(bucketFor(root, profile, key), `${key}.skip`), reason + '\n');
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
}

/**
 * The name of a source root's marker in `roots/`: `knowledge` and `decisions`
 * for the default roots (as v0.2.0 wrote them), otherwise `source-` and the
 * first 16 hex digits of the SHA-256 of the root's repository-relative path,
 * so any configured path makes one flat, portable file name.
 */
export function markerName(source: string): string {
  const name = source.startsWith('.agent/') ? source.slice('.agent/'.length) : '';
  return (DEFAULT_ROOT_MARKERS as readonly string[]).includes(name)
    ? name
    : 'source-' + sha256(source).slice(0, 16);
}
const DEFAULT_ROOT_MARKERS = ['knowledge', 'decisions'] as const;
const MARKER = /^(?:knowledge|decisions|source-[a-f0-9]{16})$/;
/** The marker names the store records as holding notes under `profile`. */
export function rootMarkers(root: string, profile: Profile): Set<string> {
  const folder = profileFolder(root, profile);
  const names = folder ? list(join(folder, 'roots'), relative(profile, 'roots')) : null;
  return new Set((names ?? []).filter((name) => MARKER.test(name)));
}
/**
 * Fails with SOURCE_MISSING, before anything is deleted, when a source root
 * the store records as holding notes is missing: its vectors would look unused.
 * Git keeps no empty folder, so a missing root without a marker is just empty.
 */
export function checkRoots(root: string, profile: Profile, missingRoots: readonly string[]) {
  const markers = rootMarkers(root, profile);
  const lost = missingRoots.filter((path) => markers.has(markerName(path)));
  if (lost.length) throw new AppError('SOURCE_MISSING', { paths: lost });
}
/**
 * Records which roots hold notes: a marker for a present root with at least
 * one unit, none for a present root without; a missing root keeps its marker.
 * Markers of roots no longer configured are left alone: they guard nothing.
 */
export function writeRootMarkers(
  root: string,
  profile: Profile,
  units: ReadonlyMap<string, number>,
  missingRoots: readonly string[],
) {
  const folder = join(ensureProfile(root, profile), 'roots');
  try {
    directory(folder, true);
    for (const [source, count] of units) {
      if (missingRoots.includes(source)) continue;
      const path = join(folder, markerName(source));
      if (count > 0) atomicWrite(path, '');
      else
        try {
          unlinkSync(path);
        } catch (error) {
          if (!missing(error)) throw error;
        }
    }
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
}

export type Collected = {
  /** Files deleted from the active profile. */
  removed: number;
  /** Valid vector files kept. */
  retainedVectors: number;
  /** Other profiles' folders deleted (`gc --all-profiles` only). */
  removedProfiles: number;
};
/**
 * Deletes from the active profile's folder: the vector files and skip markers
 * of keys not in `keys`, invalid files, duplicates that lost to their key's
 * winner, skip markers of keys that now have a vector, files in a bucket that
 * does not match their key, and leftover temporary files (also beside the
 * buckets and in `roots/`). Unknown names are left alone. With `allProfiles`, every other profile
 * folder goes too. The caller holds the lock and has checked the roots.
 */
export function collect(
  root: string,
  profile: Profile,
  keys: ReadonlySet<string>,
  allProfiles = false,
): Collected {
  const result: Collected = { removed: 0, retainedVectors: 0, removedProfiles: 0 };
  const store = readStore(root, profile, keys);
  const doomed = new Set([...store.invalid, ...store.duplicates]);
  const folder = profileFolder(root, profile);
  try {
    if (folder)
      for (const bucket of list(folder, relative(profile)) ?? []) {
        if (!BUCKET.test(bucket)) continue;
        const shown = relative(profile, bucket);
        for (const name of list(join(folder, bucket), shown) ?? []) {
          const vector = VECTOR_FILE.exec(name);
          const skip = SKIP_FILE.exec(name);
          const key = (vector ?? skip)?.[1];
          const unused =
            TEMPORARY.test(name) ||
            (key !== undefined &&
              (!keys.has(key) ||
                key.slice(0, 2) !== bucket ||
                doomed.has(`${shown}/${name}`) ||
                (skip !== null && store.vectors.has(key))));
          if (!unused) {
            if (vector) result.retainedVectors++;
            continue;
          }
          // unlink never follows a symlink in the last part.
          unlinkSync(join(folder, bucket, name));
          result.removed++;
        }
      }
    // Temporary files an interrupted write left beside the buckets or root markers.
    if (folder)
      for (const sub of [[], ['roots']]) {
        const path = join(folder, ...sub);
        for (const name of list(path, relative(profile, ...sub)) ?? []) {
          if (!TEMPORARY.test(name)) continue;
          unlinkSync(join(path, name));
          result.removed++;
        }
      }
    if (allProfiles) {
      const layout = layoutPath(root);
      for (const name of list(layout, `${VECTORS_DIRECTORY}/${LAYOUT}`) ?? []) {
        if (!PROFILE_DIRECTORY.test(name) || name === profileShort(profile)) continue;
        // rmSync removes symlinks inside without following them.
        rmSync(join(layout, name), { recursive: true });
        result.removedProfiles++;
      }
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('INDEX_WRITE_FAILED');
  }
  return result;
}

/**
 * Adds `GITATTRIBUTES_LINE` to the repository's `.gitattributes` unless a line
 * already says it, creating the file if needed. A `.gitattributes` that is a
 * symlink or not a regular file is never followed or written: it is left as
 * it is, `warn` is told, and nothing changes (`init` and `prepare` alike; the
 * line only keeps vector files out of diffs). Returns a function that undoes
 * the change, or null when nothing changed. Other I/O errors throw.
 */
export function ensureGitattributes(
  root: string,
  warn: (message: string) => void = () => {},
): (() => void) | null {
  const path = join(root, '.gitattributes');
  const skip = () => {
    warn(
      `.gitattributes is a symlink or not a regular file, so iglo.memory left it alone. Add the line "${GITATTRIBUTES_LINE}" where it points, if you want vector files out of diffs.`,
    );
    return null;
  };
  let existed = true;
  try {
    if (!lstatSync(path).isFile()) return skip();
  } catch (error) {
    if (!missing(error)) throw error;
    existed = false;
  }
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDWR |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o644,
    );
  } catch (error) {
    // Swapped for a symlink or a folder since the check: still never followed.
    if (linked(error) || (error instanceof Error && 'code' in error && error.code === 'EISDIR'))
      return skip();
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return skip();
    const text = readFileSync(fd, 'utf8');
    if (text.split(/\r?\n/).some((line) => line.trim() === GITATTRIBUTES_LINE)) return null;
    writeSync(fd, (text && !text.endsWith('\n') ? '\n' : '') + GITATTRIBUTES_LINE + '\n');
    const size = stat.size;
    return () => {
      if (!existed) {
        unlinkSync(path);
        return;
      }
      const undo = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW);
      try {
        ftruncateSync(undo, size);
      } finally {
        closeSync(undo);
      }
    };
  } finally {
    closeSync(fd);
  }
}
