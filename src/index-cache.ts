import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { endianness } from 'node:os';
import { join } from 'node:path';
import { version } from '@/package.json';
import { CHUNKER, racyAfterNow, sha256, walkSources, type SourceDocument } from '@/src/chunks';
import { sourcesOf, type Config } from '@/src/config';
import { readBytes } from '@/src/files';
import { FRONTMATTER } from '@/src/frontmatter';
import { LEXICAL_PROFILE, type StoredLexical } from '@/src/lexical';
import { cacheDirectory } from '@/src/paid-cache';
import type { Profile, StoredChunk, StoredItem } from '@/src/store';
import { storeFiles, type SkipReason, type StoredVector } from '@/src/vectors';

/**
 * A local, derived cache of the built index (docs/decisions.md, "Derived
 * index cache"), outside every repository: `<cache directory>/index/v1/`.
 * An entry holds what a build read and computed: every source, passage and
 * item, the vector store's answer for their keys, both BM25 indexes and every
 * vector and norm in one binary pack, so a hit reads one file instead of
 * every note being chunked and every vector file opened.
 *
 * The entry's key is a digest of content and settings only, never of the
 * worktree's path: the build-affecting code (version, chunker, frontmatter
 * and lexical profiles, byte order), the config, the embedding profile, every note's path
 * and raw bytes, and the name of every vector file and skip marker in the
 * profile's buckets. Vector file names carry a digest of their bytes, so two
 * worktrees with the same notes and store share an entry. A file modified in
 * place keeps its name, so each worktree also keeps a stamp: the status (size,
 * times, inode) of every store file when it last checked the entry against
 * the files themselves. While the stamp matches, a hit reads no vector file;
 * otherwise the store is read as an uncached build would read it, and the
 * entry is used only if the result is the same.
 *
 * Everything here is best effort: an unreadable, damaged or mismatched entry,
 * or a failed write, means an uncached build, never a failed command.
 */
const FORMAT = 'iglo.memory/index-cache/v1';
const MAGIC = Buffer.from('IGLOIDX1');
/** Newest entries kept, and most bytes they may take together (the newest is always kept). */
const MAX_ENTRIES = 8;
const MAX_BYTES = 2 * 1024 ** 3;
const MAX_STAMPS = 64;
/** Temporary files older than this are leftovers of an interrupted write. */
const STALE_TEMPORARY_MS = 10 * 60 * 1000;
const ENTRY = /^[a-f0-9]{64}\.idx$/;
const TEMPORARY = /^\.tmp-[0-9a-f-]{36}$/;

/**
 * The index cache folder: `index` in the paid-call cache directory
 * (src/paid-cache.ts, `cacheDirectory`), so `IGLO_MEMORY_CACHE=off` disables
 * both and `IGLO_MEMORY_CACHE_DIR` moves both. Null when disabled or the
 * settings are invalid: the index cache never fails a command.
 */
export function indexCacheDirectory(
  env: Record<string, string | undefined> = process.env,
): string | null {
  try {
    const base = cacheDirectory(env);
    return base === null ? null : join(base, 'index');
  } catch {
    return null;
  }
}

/** What a build read and derived: all units, the store's answer for their keys, both BM25 indexes. */
export type CachedParts = {
  sources: SourceDocument[];
  chunks: StoredChunk[];
  items: StoredItem[];
  store: {
    vectors: Map<string, StoredVector>;
    skips: Map<string, SkipReason>;
    invalid: string[];
    dimensions: number | null;
  };
  lexical: StoredLexical;
  itemLexical: StoredLexical;
};
type Header = {
  format: string;
  key: string;
  sources: SourceDocument[];
  chunks: StoredChunk[];
  items: StoredItem[];
  store: {
    keys: string[];
    skips: [string, SkipReason][];
    invalid: string[];
    dimensions: number | null;
  };
  lexical: StoredLexical;
  itemLexical: StoredLexical;
};
/**
 * What this process's cache did, for tests: entries used (`verified` of them
 * after reading the store, as on a worktree's first use) and saved.
 */
export const indexCacheCounts = { hits: 0, verified: 0, saved: 0 };
/** Store file times at or after `racyAfter()` are too recent for a stamp; tests replace it. */
export const stampClock = { racyAfter: racyAfterNow };
/**
 * The state of one worktree's files: `key` names the entry, `files` the store
 * files' status. `racy`: a store file changed too recently for its status to
 * prove it unchanged later (a rewrite within the same timestamp keeps it), so
 * no stamp is written and the next run checks the files again.
 */
export type Fingerprint = { key: string; files: string; racy: boolean };

/** Digest of what decides a build besides the notes. */
function settings(config: Config, profile: Profile): string {
  return JSON.stringify([
    FORMAT,
    version,
    CHUNKER,
    FRONTMATTER,
    LEXICAL_PROFILE,
    endianness(),
    profile.profile,
    config,
  ]);
}
/** The store part of a fingerprint: file names for the key, their status for the stamp. */
function storeState(root: string, profile: Profile) {
  const files = storeFiles(root, profile);
  const names = new Bun.CryptoHasher('sha256');
  const stats = new Bun.CryptoHasher('sha256');
  const recent = stampClock.racyAfter();
  let racy = false;
  names.update(files === null ? 'absent\n' : 'present\n');
  for (const { name, stat } of files ?? []) {
    names.update(name + '\n');
    stats.update(
      [name, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.ino, stat.dev].join(' ') + '\n',
    );
    racy ||= stat.mtimeNs >= recent || stat.ctimeNs >= recent;
  }
  return { names: names.digest('hex'), files: stats.digest('hex'), racy };
}
/** Collects the notes' paths and raw bytes, in walk order, into a digest. */
export function noteDigest() {
  const hasher = new Bun.CryptoHasher('sha256');
  return {
    add(source: string, bytes: Uint8Array) {
      hasher.update(`${source}\0${bytes.length}\0`);
      hasher.update(bytes);
    },
    digest: () => hasher.digest('hex'),
  };
}
function fingerprintOf(
  notes: string,
  store: { names: string; files: string; racy: boolean },
  head: string,
): Fingerprint {
  return {
    key: sha256(JSON.stringify([head, notes, store.names])),
    files: store.files,
    racy: store.racy,
  };
}

export class IndexCache {
  private readonly entries: string;
  private readonly stamps: string;
  private readonly head: string;
  /** Set when the entry did not match this worktree's store; `save` then does nothing. */
  private mismatched = false;
  constructor(
    directory: string,
    private readonly root: string,
    private readonly config: Config,
    private readonly profile: Profile,
  ) {
    this.entries = join(directory, 'v1', 'entries');
    this.stamps = join(directory, 'v1', 'stamps');
    this.head = settings(config, profile);
  }

  /**
   * The worktree's fingerprint now: reads every note and lists the store.
   * Null when either looks unusual (a symlink, an unreadable file): the
   * uncached build then reports it as it always does.
   */
  fingerprint(): Fingerprint | null {
    try {
      const notes = noteDigest();
      walkSources(
        this.root,
        (source, path) => notes.add(source, readBytes(path)),
        {},
        sourcesOf(this.config),
      );
      return fingerprintOf(notes.digest(), storeState(this.root, this.profile), this.head);
    } catch {
      return null;
    }
  }
  /**
   * The fingerprint after a build, from the note bytes the build itself read
   * (`notes`) and the store listed again now: equal to the one taken before
   * only when the build saw the same content.
   */
  after(notes: string): Fingerprint | null {
    try {
      return fingerprintOf(notes, storeState(this.root, this.profile), this.head);
    } catch {
      return null;
    }
  }

  private entryPath(key: string) {
    return join(this.entries, `${key}.idx`);
  }
  private stampPath() {
    return join(this.stamps, sha256(realpathSync(this.root)) + '.json');
  }

  /**
   * The entry for `fingerprint`, or null. `verify` reads the store as an
   * uncached build would; it runs when this worktree's stamp does not match,
   * and the entry is used only when it returns the same store.
   */
  load(
    fingerprint: Fingerprint,
    verify: (keys: string[]) => CachedParts['store'],
  ): CachedParts | null {
    try {
      const read = readEntry(this.entryPath(fingerprint.key), fingerprint.key);
      if (!read) return null;
      const { parts, checksum } = read;
      const stamp = JSON.stringify({
        key: fingerprint.key,
        entry: checksum,
        files: fingerprint.files,
      });
      if (readStamp(this.stampPath()) !== stamp) {
        const units = [...parts.chunks, ...parts.items].map((unit) => unit.vector);
        if (!sameStore(verify(units), parts.store)) {
          // This worktree's store differs from the one the entry was built
          // from under the same names (a file damaged in place): never
          // replace the shared entry with this worktree's build.
          this.mismatched = true;
          return null;
        }
        if (!fingerprint.racy) this.writeStamp(stamp);
        indexCacheCounts.verified++;
      }
      try {
        const now = new Date();
        utimesSync(this.entryPath(fingerprint.key), now, now);
      } catch {
        /* Only the eviction order. */
      }
      indexCacheCounts.hits++;
      return parts;
    } catch {
      return null;
    }
  }

  /** Writes the entry and this worktree's stamp, then evicts old entries. Never throws. */
  save(fingerprint: Fingerprint, parts: CachedParts): void {
    if (this.mismatched) return;
    try {
      const { bytes, checksum } = encodeEntry(fingerprint.key, parts);
      writeAtomic(this.entries, this.entryPath(fingerprint.key), bytes);
      indexCacheCounts.saved++;
      if (!fingerprint.racy)
        this.writeStamp(
          JSON.stringify({ key: fingerprint.key, entry: checksum, files: fingerprint.files }),
        );
      evict(this.entries, ENTRY, MAX_ENTRIES, MAX_BYTES, this.entryPath(fingerprint.key));
      evict(this.stamps, /^[a-f0-9]{64}\.json$/, MAX_STAMPS, Infinity, this.stampPath());
    } catch {
      /* The cache is an optimization. */
    }
  }
  private writeStamp(stamp: string) {
    try {
      writeAtomic(this.stamps, this.stampPath(), Buffer.from(stamp));
    } catch {
      /* The next hit checks the store again. */
    }
  }
}

/** Whether two reads of the store give the same build. */
function sameStore(a: CachedParts['store'], b: CachedParts['store']): boolean {
  if (
    a.dimensions !== b.dimensions ||
    a.vectors.size !== b.vectors.size ||
    a.skips.size !== b.skips.size ||
    JSON.stringify(a.invalid) !== JSON.stringify(b.invalid) ||
    [...a.skips].some(([key, reason]) => b.skips.get(key) !== reason)
  )
    return false;
  const bytes = (values: Float32Array) =>
    Buffer.from(values.buffer, values.byteOffset, values.byteLength);
  for (const [key, vector] of a.vectors) {
    const other = b.vectors.get(key);
    if (!other || vector.norm !== other.norm || !bytes(vector.values).equals(bytes(other.values)))
      return false;
  }
  return true;
}

/**
 * The entry file: magic, header length (u32 LE), four zero bytes, the header
 * JSON padded to 8 bytes, the norms (float64) and vectors (float32) in host
 * order, in the order of `store.keys`, then an xxHash3 of everything before
 * it (u64 LE).
 */
function encodeEntry(key: string, parts: CachedParts) {
  const { store } = parts;
  const keys = [...store.vectors.keys()];
  const header: Header = {
    format: FORMAT,
    key,
    sources: parts.sources,
    chunks: parts.chunks,
    items: parts.items,
    store: {
      keys,
      skips: [...store.skips],
      invalid: store.invalid,
      dimensions: store.dimensions,
    },
    lexical: parts.lexical,
    itemLexical: parts.itemLexical,
  };
  const json = Buffer.from(JSON.stringify(header));
  const dimensions = store.dimensions ?? 0;
  const dataOffset = align8(16 + json.length);
  const vectorsOffset = dataOffset + keys.length * 8;
  const size = vectorsOffset + keys.length * dimensions * 4 + 8;
  const buffer = new ArrayBuffer(size);
  const bytes = new Uint8Array(buffer);
  bytes.set(MAGIC, 0);
  new DataView(buffer).setUint32(8, json.length, true);
  bytes.set(json, 16);
  const norms = new Float64Array(buffer, dataOffset, keys.length);
  const values = new Float32Array(buffer, vectorsOffset, keys.length * dimensions);
  keys.forEach((vectorKey, at) => {
    const vector = store.vectors.get(vectorKey)!;
    norms[at] = vector.norm;
    values.set(vector.values, at * dimensions);
  });
  const checksum = Bun.hash.xxHash3(bytes.subarray(0, size - 8));
  new DataView(buffer).setBigUint64(size - 8, checksum, true);
  return { bytes, checksum: checksum.toString(16) };
}
const align8 = (offset: number) => Math.ceil(offset / 8) * 8;

/** Reads and checks an entry; null when it is missing, damaged or of another key. */
function readEntry(path: string, key: string): { parts: CachedParts; checksum: string } | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  let buffer: ArrayBuffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 24) return null;
    // A fresh buffer, so the float views below are aligned.
    buffer = new ArrayBuffer(stat.size);
    const bytes = new Uint8Array(buffer);
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!read) return null;
      offset += read;
    }
  } finally {
    closeSync(fd);
  }
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const size = bytes.length;
  if (!Buffer.from(buffer, 0, 8).equals(MAGIC)) return null;
  const checksum = view.getBigUint64(size - 8, true);
  if (Bun.hash.xxHash3(bytes.subarray(0, size - 8)) !== checksum) return null;
  const length = view.getUint32(8, true);
  if (16 + length > size - 8) return null;
  const header = JSON.parse(Buffer.from(buffer, 16, length).toString('utf8')) as Header;
  if (header.format !== FORMAT || header.key !== key) return null;
  const { keys, dimensions } = header.store;
  const width = dimensions ?? 0;
  const dataOffset = align8(16 + length);
  const vectorsOffset = dataOffset + keys.length * 8;
  if (vectorsOffset + keys.length * width * 4 + 8 !== size) return null;
  const norms = new Float64Array(buffer, dataOffset, keys.length);
  const vectors = new Map<string, StoredVector>();
  keys.forEach((vectorKey, at) =>
    vectors.set(vectorKey, {
      values: new Float32Array(buffer, vectorsOffset + at * width * 4, width),
      norm: norms[at]!,
    }),
  );
  return {
    parts: {
      sources: header.sources,
      chunks: header.chunks,
      items: header.items,
      store: {
        vectors,
        skips: new Map(header.store.skips),
        invalid: header.store.invalid,
        dimensions,
      },
      lexical: header.lexical,
      itemLexical: header.itemLexical,
    },
    checksum: checksum.toString(16),
  };
}

function readStamp(path: string): string | null {
  try {
    return readBytes(path).toString('utf8');
  } catch {
    return null;
  }
}

/** Private folder, temporary file synced and renamed into place: readers see a whole file or none. */
function writeAtomic(folder: string, path: string, bytes: Uint8Array) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!lstatSync(folder).isDirectory()) throw new Error('Invalid cache directory');
  const temporary = join(folder, `.tmp-${crypto.randomUUID()}`);
  let created = false;
  try {
    const fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    created = true;
    try {
      for (let offset = 0; offset < bytes.length;)
        offset += writeSync(fd, bytes, offset, bytes.length - offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
    created = false;
  } finally {
    if (created)
      try {
        unlinkSync(temporary);
      } catch {
        /* Keep the original outcome. */
      }
  }
}

/**
 * Keeps the `count` most recently used files matching `pattern` that fit in
 * `bytes` together (`newest`, the one just written, always stays) and deletes the rest, with
 * leftover temporary files. A reader that already opened a deleted file
 * keeps reading it; one that has not misses and builds.
 */
function evict(folder: string, pattern: RegExp, count: number, bytes: number, newest: string) {
  const now = Date.now();
  const files: { path: string; mtime: number; size: number }[] = [];
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    try {
      const stat = lstatSync(path);
      if (TEMPORARY.test(name)) {
        if (now - stat.mtimeMs > STALE_TEMPORARY_MS) unlinkSync(path);
      } else if (pattern.test(name) && stat.isFile())
        files.push({ path, mtime: stat.mtimeMs, size: stat.size });
    } catch {
      /* Removed by another process. */
    }
  }
  // The file just written first, whatever the clock's resolution made its time.
  files.sort((a, b) => Number(b.path === newest) - Number(a.path === newest) || b.mtime - a.mtime);
  let total = 0;
  files.forEach((file, at) => {
    total += file.size;
    if (at === 0 || (at < count && total <= bytes)) return;
    try {
      unlinkSync(file.path);
    } catch {
      /* Removed by another process. */
    }
  });
}
