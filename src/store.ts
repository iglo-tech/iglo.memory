import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { endianness } from 'node:os';
import { DEFAULT_MODEL, type Config } from '@/src/config';
import {
  CHUNKER,
  chunkItems,
  codePointLength,
  RACY_WINDOW_NS,
  storedPrefix,
  sha256,
  type Chunk,
  type FileStat,
  type Item,
  type SourceDocument,
  type StoredSource,
} from '@/src/chunks';
import { FRONTMATTER, validMetadata, type Metadata } from '@/src/frontmatter';
import { budgetFor, DOCUMENT_FORMAT } from '@/src/token-budget';
import { decodeLexical, encodeLexical, type LexicalIndex } from '@/src/lexical';
import { BASE_URL } from '@/src/embedding';
import { AppError } from '@/src/errors';
import { timed } from '@/src/timings';
import { atomicWrite, directory, exists, missing, readBytes, record } from '@/src/files';
import { version } from '@/package.json';

export type Profile = {
  profile: string;
  baseUrl: string;
  model: string;
  dimensions: number | null;
  encodingFormat: 'float';
  chunker: string;
  inputFormatting: string;
  normalization: string;
  tokenizer: string;
  queryFormatting: string;
};
export type StoredChunk = Chunk & { vector: string; vectorHash: string };
export type StoredItem = Item & { vector: string; vectorHash: string };
/**
 * Schema 3 adds `items`, the list items and table rows of each passage
 * (src/chunks.ts, `chunkItems`), with their own BM25 index. On disk an item is
 * only `{ passageId, vector, vectorHash }`: the rest is derived from its parent
 * passage when the snapshot is read, and must match.
 *
 * Schema 4 stores the published vectors in one packed file (`vectorPack`) and
 * the lexical indexes by unit position (src/lexical.ts, `encodeLexical`); see
 * docs/decisions.md, "Faster search: overlap, earlier hedge, packed index".
 */
export const SCHEMA_VERSION = 4;
/**
 * The build that recorded the snapshot's `FileStat`s. Stored passages of an
 * unchanged file are reused only by the same build, so a new version reads
 * every file again once, even where chunking changed without a CHUNKER bump.
 * `FRONTMATTER` is part of it, because stored sources carry their metadata.
 */
export const SCANNER = `${CHUNKER}/${FRONTMATTER}/${version}`;
/**
 * The packed vector file: each distinct vector once, as float32 little-endian
 * values, in the order its name first appears among the passages and then the
 * items. `checksum` is the XXH3-64 of the file, which names it.
 */
export type VectorPack = { checksum: string; count: number };
export type Snapshot = {
  schemaVersion: typeof SCHEMA_VERSION;
  project: string;
  preparedAt: string;
  profile: Profile;
  documents: number;
  chunks: StoredChunk[];
  items: StoredItem[];
  sources: SourceDocument[];
  lexical: LexicalIndex;
  itemLexical: LexicalIndex;
  /** Set once published, and on every snapshot read from disk. */
  vectorPack?: VectorPack;
  /** `SCANNER` of the build that recorded the sources' `FileStat`s. */
  scanner?: string;
};
export type Receipt = {
  schemaVersion?: 2;
  profile: Profile;
  chunkHash: string;
  vector: string;
  vectorHash: string;
};
export const indexPath = (root: string) => join(root, '.agent', 'memory-index');
const PACK = /^vectors-([a-f0-9]{16})\.pack$/;
const packPath = (root: string, checksum: string) =>
  join(indexPath(root), `vectors-${checksum.slice('xxh3:'.length)}.pack`);
const checksumOf = (bytes: Uint8Array) =>
  'xxh3:' + Bun.hash.xxHash3(bytes).toString(16).padStart(16, '0');
/** Distinct vector names in pack order: first appearance among passages, then items. */
export function packOrder(snapshot: Pick<Snapshot, 'chunks' | 'items'>): string[] {
  return [...new Set([...snapshot.chunks, ...snapshot.items].map((unit) => unit.vector))];
}
export const vectorName = (profile: Profile, hash: string) =>
  `sha256-${sha256(JSON.stringify([profile.profile, CHUNKER, hash]))}.f32`;
const digest = (v: unknown): v is string =>
  typeof v === 'string' && /^sha256:[a-f0-9]{64}$/.test(v);
const whole = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export function profileFor(model: string, dimensions: number | null): Profile {
  const p = {
    baseUrl: BASE_URL,
    model,
    dimensions,
    encodingFormat: 'float' as const,
    chunker: CHUNKER,
    inputFormatting: DOCUMENT_FORMAT,
    tokenizer: budgetFor(model).tokenizerVersion,
    queryFormatting: budgetFor(model).queryFormatVersion,
    normalization: 'lf-v1',
  };
  return {
    ...p,
    profile:
      'sha256:' +
      sha256(
        JSON.stringify([
          p.baseUrl,
          p.model,
          p.dimensions,
          p.encodingFormat,
          p.inputFormatting,
          p.chunker,
          p.normalization,
          p.tokenizer,
          p.queryFormatting,
        ]),
      ),
  };
}
function parseProfile(v: unknown, config: Config): Profile {
  if (
    !record(v) ||
    typeof v.model !== 'string' ||
    !digest(v.profile) ||
    !(v.dimensions === null || (whole(v.dimensions) && v.dimensions > 0))
  )
    throw new AppError('INDEX_INVALID');
  if (config.embedding.model === DEFAULT_MODEL && v.dimensions !== null && v.dimensions !== 4096)
    throw new AppError('INDEX_INVALID');
  const expected = profileFor(config.embedding.model, v.dimensions as number | null);
  for (const key of [
    'baseUrl',
    'model',
    'encodingFormat',
    'chunker',
    'inputFormatting',
    'normalization',
    'tokenizer',
    'queryFormatting',
  ] as const) {
    if (v[key] !== expected[key]) throw new AppError('INDEX_INCOMPATIBLE');
  }
  if (v.profile !== expected.profile) throw new AppError('INDEX_INVALID');
  return expected;
}
function safeSource(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.isWellFormed() &&
    /^\.agent\/(knowledge|decisions)\/.+\.md$/.test(v) &&
    // oxlint-disable-next-line no-control-regex -- Persisted paths cannot contain NUL bytes.
    !/[\\\x00]/.test(v) &&
    v.split('/').every((x) => x !== '..' && x !== '.' && x !== '')
  );
}
function parseReceipt(v: unknown, config: Config): Receipt {
  if (!record(v) || v.schemaVersion !== 2 || !digest(v.chunkHash) || !digest(v.vectorHash))
    throw new AppError('INDEX_INVALID');
  const profile = parseProfile(v.profile, config);
  if (profile.dimensions === null || v.vector !== vectorName(profile, v.chunkHash))
    throw new AppError('INDEX_INVALID');
  return {
    schemaVersion: 2,
    profile,
    chunkHash: v.chunkHash,
    vector: v.vector as string,
    vectorHash: v.vectorHash,
  };
}
function cleanText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\r');
}
function headingText(value: unknown): value is string {
  return cleanText(value) && !value.includes('\n') && !value.includes('\0');
}
export function sourcePosition(source: SourceDocument, offset: number) {
  let low = 0,
    high = source.lineStarts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (source.lineStarts[middle]! <= offset) low = middle;
    else high = middle;
  }
  return { line: low + 1, column: offset - source.lineStarts[low]! + 1 };
}
const decimal = (v: unknown): v is string =>
  typeof v === 'string' && /^-?(?:0|[1-9]\d{0,30})$/.test(v);
function parseStat(v: unknown): FileStat | undefined {
  if (v === undefined) return undefined;
  if (
    !record(v) ||
    Object.keys(v).length !== 4 ||
    !whole(v.size) ||
    !decimal(v.mtime) ||
    !decimal(v.ctime) ||
    !decimal(v.ino)
  )
    throw new AppError('INDEX_INVALID');
  return { size: v.size, mtime: v.mtime, ctime: v.ctime, ino: v.ino };
}
function parseSources(value: unknown, chunks: StoredChunk[], count: number): SourceDocument[] {
  if (!Array.isArray(value) || value.length !== count) throw new AppError('INDEX_INVALID');
  const passages = new Map(chunks.map((chunk) => [chunk.passageId, chunk]));
  const used = new Set<string>(),
    names = new Set<string>();
  const sources: SourceDocument[] = [];
  for (const item of value as unknown[]) {
    if (
      !record(item) ||
      !safeSource(item.source) ||
      names.has(item.source) ||
      !digest(item.sourceHash) ||
      !whole(item.length) ||
      !Array.isArray(item.lineStarts) ||
      !Array.isArray(item.spans)
    )
      throw new AppError('INDEX_INVALID');
    names.add(item.source);
    const spans: SourceDocument['spans'] = [];
    const parts: string[] = [];
    let offset = 0;
    for (const span of item.spans as unknown[]) {
      if (
        !record(span) ||
        !whole(span.start) ||
        !whole(span.end) ||
        span.start !== offset ||
        span.end <= span.start ||
        span.end > item.length
      )
        throw new AppError('INDEX_INVALID');
      let text: string;
      if (Object.hasOwn(span, 'passageId')) {
        if (!digest(span.passageId) || Object.hasOwn(span, 'text') || used.has(span.passageId))
          throw new AppError('INDEX_INVALID');
        const passage = passages.get(span.passageId);
        if (
          !passage ||
          passage.source !== item.source ||
          passage.start !== span.start ||
          passage.end !== span.end
        )
          throw new AppError('INDEX_INVALID');
        used.add(span.passageId);
        text = passage.text;
        spans.push({ start: span.start, end: span.end, passageId: span.passageId });
      } else {
        if (
          !cleanText(span.text) ||
          span.text.trim() ||
          codePointLength(span.text) !== span.end - span.start
        )
          throw new AppError('INDEX_INVALID');
        text = span.text;
        spans.push({ start: span.start, end: span.end, text });
      }
      parts.push(text);
      offset = span.end;
    }
    const text = parts.join('');
    if (offset !== item.length || 'sha256:' + sha256(text) !== item.sourceHash)
      throw new AppError('INDEX_INVALID');
    const lineStarts = [0];
    let index = 0;
    for (const char of text) {
      index++;
      if (char === '\n') lineStarts.push(index);
    }
    if (
      item.lineStarts.length !== lineStarts.length ||
      item.lineStarts.some((position: unknown, i: number) => position !== lineStarts[i])
    )
      throw new AppError('INDEX_INVALID');
    // Absent in snapshots from before metadata (v0.1.14 and earlier): none until read again.
    // Metadata is informational, so stored metadata that is not valid is dropped
    // rather than failing the snapshot. The file's stat goes with it, so the
    // next `prepare` reads the file again and records its metadata anew.
    const metadata = validMetadata(item.metadata) ? item.metadata : undefined;
    const stat = item.metadata === undefined || metadata ? parseStat(item.stat) : undefined;
    const source: SourceDocument = {
      source: item.source,
      sourceHash: item.sourceHash,
      length: item.length,
      lineStarts,
      spans,
      ...(metadata !== undefined && { metadata }),
      ...(stat && { stat }),
    };
    for (const span of spans) {
      if (!('passageId' in span)) continue;
      const passage = passages.get(span.passageId)!;
      if (
        passage.startLine !== sourcePosition(source, span.start).line ||
        passage.endLine !== sourcePosition(source, span.end - 1).line
      )
        throw new AppError('INDEX_INVALID');
    }
    sources.push(source);
  }
  if (used.size !== chunks.length) throw new AppError('INDEX_INVALID');
  return sources;
}
export function parseSnapshot(v: unknown, config: Config): Snapshot {
  if (!record(v)) throw new AppError('INDEX_INVALID');
  // Schemas 1 and 2 predate items: `prepare` rebuilds them, reusing every vector.
  if (v.schemaVersion !== SCHEMA_VERSION) throw new AppError('INDEX_INCOMPATIBLE');
  if (v.project !== config.project) throw new AppError('INDEX_INCOMPATIBLE');
  if (v.scanner !== undefined && typeof v.scanner !== 'string') throw new AppError('INDEX_INVALID');
  if (
    !whole(v.documents) ||
    !Array.isArray(v.chunks) ||
    typeof v.preparedAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v.preparedAt) ||
    !Number.isFinite(Date.parse(v.preparedAt))
  )
    throw new AppError('INDEX_INVALID');
  const profile = parseProfile(v.profile, config);
  const chunks: StoredChunk[] = [];
  // Each passage's verified context prefix, which its items share.
  const prefixes: string[] = [];
  const identities = new Set<string>(),
    vectors = new Map<string, string>();
  for (const item of v.chunks as unknown[]) {
    if (
      !record(item) ||
      !safeSource(item.source) ||
      !headingText(item.heading) ||
      !Array.isArray(item.headings) ||
      !item.headings.every(headingText) ||
      item.heading !== (item.headings.at(-1) ?? '') ||
      !cleanText(item.text) ||
      !item.text.trim() ||
      !whole(item.start) ||
      !whole(item.end) ||
      item.end <= item.start ||
      codePointLength(item.text) !== item.end - item.start ||
      !whole(item.startLine) ||
      item.startLine < 1 ||
      !whole(item.endLine) ||
      item.endLine < item.startLine ||
      !digest(item.chunkHash) ||
      !digest(item.passageId) ||
      !digest(item.vectorHash)
    )
      throw new AppError('INDEX_INVALID');
    const chunk: Chunk = {
      source: item.source,
      heading: item.heading,
      headings: item.headings,
      text: item.text,
      start: item.start,
      end: item.end,
      startLine: item.startLine,
      endLine: item.endLine,
      chunkHash: item.chunkHash,
      passageId: item.passageId,
    };
    const prefix = storedPrefix(config.project, chunk, config.embedding.model, chunk.chunkHash);
    if (
      prefix === undefined ||
      chunk.passageId !==
        'sha256:' +
          sha256(JSON.stringify([chunk.source, chunk.start, chunk.end, sha256(chunk.text)])) ||
      item.vector !== vectorName(profile, chunk.chunkHash) ||
      identities.has(chunk.passageId) ||
      (vectors.has(item.vector as string) && vectors.get(item.vector as string) !== item.vectorHash)
    )
      throw new AppError('INDEX_INVALID');
    identities.add(chunk.passageId);
    vectors.set(item.vector as string, item.vectorHash);
    chunks.push({ ...chunk, vector: item.vector as string, vectorHash: item.vectorHash });
    prefixes.push(prefix);
  }
  if (chunks.length && profile.dimensions === null) throw new AppError('INDEX_INVALID');
  const sources = timed('snapshot sources', () =>
    parseSources(v.sources, chunks, v.documents as number),
  );
  const lexical = timed('snapshot lexical', () => decodeLexical(v.lexical, chunks));
  const derived = timed('snapshot item derivation', () =>
    chunks.flatMap((chunk, index) =>
      chunkItems(config.project, chunk, config.embedding.model, prefixes[index]),
    ),
  );
  if (!Array.isArray(v.items) || v.items.length !== derived.length)
    throw new AppError('INDEX_INVALID');
  const items: StoredItem[] = [];
  for (const [index, item] of (v.items as unknown[]).entries()) {
    const expected = derived[index]!;
    if (
      !record(item) ||
      item.passageId !== expected.passageId ||
      identities.has(expected.passageId) ||
      !digest(item.vectorHash) ||
      item.vector !== vectorName(profile, expected.chunkHash) ||
      (vectors.has(item.vector) && vectors.get(item.vector) !== item.vectorHash)
    )
      throw new AppError('INDEX_INVALID');
    identities.add(expected.passageId);
    vectors.set(item.vector, item.vectorHash);
    items.push({ ...expected, vector: item.vector, vectorHash: item.vectorHash });
  }
  const itemLexical = timed('snapshot item lexical', () => decodeLexical(v.itemLexical, items));
  const pack = v.vectorPack;
  if (
    !record(pack) ||
    typeof pack.checksum !== 'string' ||
    !/^xxh3:[a-f0-9]{16}$/.test(pack.checksum) ||
    pack.count !== vectors.size
  )
    throw new AppError('INDEX_INVALID');
  return {
    schemaVersion: SCHEMA_VERSION,
    project: config.project,
    preparedAt: v.preparedAt,
    profile,
    documents: v.documents,
    chunks,
    items,
    sources,
    lexical,
    itemLexical,
    vectorPack: { checksum: pack.checksum, count: vectors.size },
    ...(v.scanner !== undefined && { scanner: v.scanner }),
  };
}
/**
 * The frontmatter metadata of each passage's note, as a field to spread into a
 * search result or a `get` passage: none when the note has none.
 */
export function metadataFields(snapshot: Pick<Snapshot, 'sources'>) {
  const bySource = new Map(snapshot.sources.map((source) => [source.source, source.metadata]));
  return (chunk: Pick<Chunk, 'source'>): { metadata?: Metadata } => {
    const metadata = bySource.get(chunk.source);
    return metadata ? { metadata } : {};
  };
}
/**
 * The snapshot's sources by path, each with its passages and items, for
 * `scanSources` to reuse while a file is unchanged. Empty when another build
 * recorded the file statuses (`SCANNER`).
 */
export function storedSources(snapshot: Snapshot): Map<string, StoredSource> {
  const stored = new Map<string, StoredSource>();
  if (snapshot.scanner !== SCANNER) return stored;
  const strip = <T extends { vector: string; vectorHash: string }>({
    vector: _vector,
    vectorHash: _hash,
    ...unit
  }: T) => unit;
  const passages = new Map(snapshot.chunks.map((chunk) => [chunk.passageId, chunk]));
  const items = Map.groupBy(snapshot.items, (item) => item.parent);
  for (const document of snapshot.sources) {
    if (!document.stat) continue;
    const chunks = document.spans.flatMap((span) =>
      'passageId' in span ? [strip(passages.get(span.passageId)!)] : [],
    );
    stored.set(document.source, {
      document,
      chunks,
      items: chunks.flatMap((chunk) => (items.get(chunk.passageId) ?? []).map(strip)),
    });
  }
  return stored;
}
/**
 * The stored form: items keep only what cannot be derived from their passage,
 * and the lexical indexes refer to units by position.
 */
export function serializeSnapshot(snapshot: Snapshot): string {
  return JSON.stringify({
    ...snapshot,
    lexical: encodeLexical(snapshot.lexical, snapshot.chunks),
    itemLexical: encodeLexical(snapshot.itemLexical, snapshot.items),
    items: snapshot.items.map(({ passageId, vector, vectorHash }) => ({
      passageId,
      vector,
      vectorHash,
    })),
  });
}
export function readSnapshot(root: string, config: Config): Snapshot {
  try {
    directory(join(root, '.agent'));
    directory(indexPath(root));
    const bytes = timed('snapshot read', () => readBytes(join(indexPath(root), 'snapshot.json')));
    const value = timed('snapshot JSON.parse', () => JSON.parse(bytes.toString('utf8')));
    return timed('snapshot validate', () => parseSnapshot(value, config));
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (missing(error)) throw new AppError('INDEX_NOT_READY');
    throw new AppError('INDEX_INVALID', {
      reason: error instanceof SyntaxError ? 'snapshot_malformed' : 'snapshot_unreadable',
    });
  }
}
// Source paths of the published snapshot, read leniently: a snapshot that another
// profile or project wrote still shows which documents a new preparation would drop.
export function publishedSources(root: string): string[] {
  try {
    const value: unknown = JSON.parse(
      readBytes(join(indexPath(root), 'snapshot.json')).toString('utf8'),
    );
    if (!record(value)) return [];
    return [value.sources, value.chunks].flatMap((list) =>
      Array.isArray(list)
        ? list.flatMap((item) =>
            record(item) && typeof item.source === 'string' ? [item.source] : [],
          )
        : [],
    );
  } catch {
    return [];
  }
}
export function vectorBytes(vector: ArrayLike<number>): Buffer {
  const bytes = Buffer.alloc(vector.length * 4);
  for (let index = 0; index < vector.length; index++) bytes.writeFloatLE(vector[index]!, index * 4);
  return bytes;
}
const littleEndian = endianness() === 'LE';
/** The little-endian bytes of `values`, without a copy on little-endian hosts. */
function floatBytes(values: Float32Array): Uint8Array {
  return littleEndian
    ? new Uint8Array(values.buffer, values.byteOffset, values.byteLength)
    : vectorBytes(values);
}
/**
 * Fills `values` from the regular file at `path`, which must be exactly that
 * long, and converts from little-endian on other hosts. Returns the bytes read.
 */
function readFloatsInto(path: string, values: Float32Array): Uint8Array {
  const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== bytes.length) throw new AppError('INDEX_INVALID');
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!read) throw new AppError('INDEX_INVALID');
      offset += read;
    }
  } finally {
    closeSync(fd);
  }
  if (!littleEndian) {
    const copy = bytes.slice();
    const view = new DataView(copy.buffer);
    for (let i = 0; i < values.length; i++) values[i] = view.getFloat32(i * 4, true);
    return copy;
  }
  return bytes;
}
/** The norm of a stored vector, which must be finite and not all zero. */
function checkedNorm(values: Float32Array): number {
  // A non-finite value makes the sum non-finite; float32 squares cannot overflow a
  // double. A zero sum means every value is zero, and float32 subnormals square to
  // nonzero doubles.
  let sumSquares = 0;
  for (let i = 0; i < values.length; i++) sumSquares += values[i]! * values[i]!;
  if (!Number.isFinite(sumSquares) || sumSquares === 0) throw new AppError('INDEX_INVALID');
  return Math.sqrt(sumSquares);
}
/**
 * Reads one staged vector file into `values`, checks its size, digest and
 * values, and returns its norm. The caller validates the vectors directory.
 */
function readVectorInto(path: string, vectorHash: string, values: Float32Array): number {
  const bytes = readFloatsInto(path, values);
  if ('sha256:' + sha256(bytes) !== vectorHash) throw new AppError('INDEX_INVALID');
  return checkedNorm(values);
}
function vectorPath(root: string, name: string) {
  return join(indexPath(root), 'vectors', name);
}
/** A staged vector file (`vectors/`): written while preparing, before it is packed. */
export function readVector(root: string, receipt: Receipt): Float32Array {
  try {
    directory(join(indexPath(root), 'vectors'));
    const values = new Float32Array(receipt.profile.dimensions!);
    readVectorInto(vectorPath(root, receipt.vector), receipt.vectorHash, values);
    return values;
  } catch (error) {
    if (missing(error)) throw error;
    throw new AppError('INDEX_INVALID');
  }
}
/**
 * The snapshot's vectors, read from its pack with one read and one checksum.
 * Every vector is a view into one block, with its norm; each must be finite
 * and nonzero. With `allowMissing`, a missing pack counts every vector missing.
 */
export function loadVectors(root: string, snapshot: Snapshot, allowMissing = false) {
  const vectors = new Map<string, Float32Array>();
  const norms = new Map<string, number>();
  const names = packOrder(snapshot);
  if (!names.length) return { vectors, norms, missingVectors: 0 };
  const pack = snapshot.vectorPack;
  if (!pack || pack.count !== names.length) throw new AppError('INDEX_INVALID');
  const dimensions = snapshot.profile.dimensions!;
  const values = new Float32Array(names.length * dimensions);
  try {
    const bytes = readFloatsInto(packPath(root, pack.checksum), values);
    if (checksumOf(bytes) !== pack.checksum)
      throw new AppError('INDEX_INVALID', { reason: 'pack_checksum' });
  } catch (error) {
    if (allowMissing && missing(error)) return { vectors, norms, missingVectors: names.length };
    if (error instanceof AppError && error.details) throw error;
    // readFloatsInto refuses a file of the wrong size before reading it.
    throw new AppError('INDEX_INVALID', {
      reason: missing(error)
        ? 'pack_missing'
        : error instanceof AppError
          ? 'pack_size'
          : 'pack_unreadable',
    });
  }
  names.forEach((name, slot) => {
    const view = values.subarray(slot * dimensions, (slot + 1) * dimensions);
    norms.set(name, checkedNorm(view));
    vectors.set(name, view);
  });
  return { vectors, norms, missingVectors: 0 };
}
/**
 * The `racyAfter` of a scan that starts now: the earlier of the wall clock and
 * the file system's own clock, less the racy window. The file system's clock
 * is the change time of a file created in the index folder, so that a remote
 * file system whose server clock lags still gets the full window. Needs the
 * index folder (`ensureIndex`); without the probe, the wall clock alone.
 */
export function scanClock(root: string): bigint {
  let now = BigInt(Date.now()) * 1_000_000n;
  const probe = join(indexPath(root), `.iglo-${crypto.randomUUID()}.tmp`);
  try {
    const fd = openSync(probe, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const stat = fstatSync(fd, { bigint: true });
      for (const time of [stat.mtimeNs, stat.ctimeNs]) if (time < now) now = time;
    } finally {
      closeSync(fd);
      unlinkSync(probe);
    }
  } catch {
    /* The wall clock alone. */
  }
  return now - RACY_WINDOW_NS;
}
export function ensureIndex(root: string) {
  try {
    directory(join(root, '.agent'));
    directory(indexPath(root), true);
    directory(join(indexPath(root), 'vectors'), true);
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
}
export function cacheReceipts(root: string, config: Config): Receipt[] {
  const receipts: Receipt[] = [];
  for (const name of readdirSync(join(indexPath(root), 'vectors')).sort()) {
    if (!/^sha256-[a-f0-9]{64}\.f32\.json$/.test(name)) continue;
    try {
      const receipt = parseReceipt(
        JSON.parse(readBytes(join(indexPath(root), 'vectors', name)).toString('utf8')),
        config,
      );
      if (name === receipt.vector + '.json') receipts.push(receipt);
    } catch {
      /* Untrusted cache artifacts are rebuilt, never used as authority. */
    }
  }
  return receipts;
}
/** Stages one vector (`vectors/`) with its receipt, so an interrupted run can reuse it. */
export function saveVector(
  root: string,
  profile: Profile,
  chunkHash: string,
  values: ArrayLike<number>,
): Receipt {
  const bytes = vectorBytes(values);
  const receipt: Receipt = {
    schemaVersion: 2,
    profile,
    chunkHash,
    vector: vectorName(profile, chunkHash),
    vectorHash: 'sha256:' + sha256(bytes),
  };
  try {
    atomicWrite(join(indexPath(root), 'vectors', receipt.vector), bytes);
    atomicWrite(
      join(indexPath(root), 'vectors', receipt.vector + '.json'),
      JSON.stringify(receipt) + '\n',
    );
    return receipt;
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
}
/**
 * Writes the pack of `values` (by vector name; each must match its unit's
 * digest), then the snapshot, which is the publication point. Both are
 * checked by reading them back first. Returns the snapshot as published.
 */
export function publish(
  root: string,
  snapshot: Snapshot,
  config: Config,
  values: ReadonlyMap<string, Float32Array>,
): Snapshot {
  const names = packOrder(snapshot);
  const dimensions = snapshot.profile.dimensions ?? 0;
  const digests = new Map(
    [...snapshot.chunks, ...snapshot.items].map((u) => [u.vector, u.vectorHash]),
  );
  const pack = new Float32Array(names.length * dimensions);
  names.forEach((name, slot) => {
    const vector = values.get(name);
    if (
      !vector ||
      vector.length !== dimensions ||
      'sha256:' + sha256(floatBytes(vector)) !== digests.get(name)
    )
      throw new AppError('INDEX_INVALID');
    pack.set(vector, slot * dimensions);
  });
  const bytes = floatBytes(pack);
  const published: Snapshot = {
    ...snapshot,
    vectorPack: { checksum: checksumOf(bytes), count: names.length },
  };
  const stored = serializeSnapshot(published);
  parseSnapshot(JSON.parse(stored), config);
  try {
    atomicWrite(packPath(root, published.vectorPack!.checksum), bytes);
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
  loadVectors(root, published);
  try {
    atomicWrite(join(indexPath(root), 'snapshot.json'), stored + '\n');
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
  return published;
}
/**
 * After publication: stages `orphans` (vectors of the previous snapshot that
 * the new one dropped, so that they stay reusable until `gc`, as before
 * packing), then removes the staged copies of packed vectors and every other
 * pack. Best effort: the snapshot is already published, and `gc` finishes
 * whatever a failure leaves.
 */
export function settle(
  root: string,
  snapshot: Snapshot,
  orphans: readonly { receipt: Receipt; values: Float32Array }[] = [],
) {
  try {
    for (const { receipt, values } of orphans)
      saveVector(root, receipt.profile, receipt.chunkHash, values);
    for (const name of packOrder(snapshot))
      for (const file of [name, name + '.json']) {
        try {
          unlinkSync(vectorPath(root, file));
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
    removePacks(root, snapshot);
  } catch {
    /* Left for gc. */
  }
}
/**
 * Whether the index may hold vectors to search: a published snapshot and a
 * nonempty pack beside it. Read without the lock and without validation, only
 * to decide whether search sends the question's embedding before loading. An
 * empty index has a zero-byte pack; one from before schema 4 has none.
 */
export function mayHoldVectors(root: string): boolean {
  try {
    const path = indexPath(root);
    if (!exists(join(path, 'snapshot.json'))) return false;
    return readdirSync(path).some((name) => {
      if (!PACK.test(name)) return false;
      const stat = lstatSync(join(path, name));
      return stat.isFile() && stat.size > 0;
    });
  } catch {
    return false;
  }
}
function removePacks(root: string, snapshot: Snapshot) {
  const current = snapshot.vectorPack && packPath(root, snapshot.vectorPack.checksum);
  for (const name of readdirSync(indexPath(root))) {
    const path = join(indexPath(root), name);
    if (PACK.test(name) && path !== current) unlinkSync(path);
  }
}
/**
 * Removes what the published snapshot does not reference: every staged vector
 * (published vectors are in the pack) and every other pack. It first checks
 * the snapshot's pack, so it never deletes anything from an invalid index.
 */
export function collect(root: string, snapshot: Snapshot) {
  const { vectors } = loadVectors(root, snapshot);
  let removed = 0;
  const path = join(indexPath(root), 'vectors');
  try {
    if (exists(path)) {
      directory(path);
      for (const name of readdirSync(path)) {
        const match = /^(sha256-[a-f0-9]{64}\.f32)(\.json)?$/.exec(name);
        if (!match) continue;
        // Unlink never follows the final symlink; unknown files and sources remain untouched.
        unlinkSync(join(path, name));
        if (!match[2]) removed++;
      }
    }
    removePacks(root, snapshot);
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
  return { project: snapshot.project, removedVectors: removed, retainedVectors: vectors.size };
}
