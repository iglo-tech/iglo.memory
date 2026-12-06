import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { endianness } from 'node:os';
import { DEFAULT_MODEL, type Config } from '@/src/config';
import {
  CHUNKER,
  chunkItems,
  codePointLength,
  storedPrefix,
  sha256,
  type Chunk,
  type FileStat,
  type Item,
  type SourceDocument,
} from '@/src/chunks';
import { validMetadata } from '@/src/frontmatter';
import { decodeLexical, type LexicalIndex } from '@/src/lexical';
import { AppError } from '@/src/errors';
import { timed } from '@/src/timings';
import { directory, missing, readBytes, record } from '@/src/files';
import { checkedNorm, profileFor, sourcePosition, type Profile } from '@/src/store';
import { vectorKey } from '@/src/vectors';

const littleEndian = endianness() === 'LE';

/**
 * The reader of the index format v0.1.19 and earlier wrote to the git-ignored
 * `.agent/memory-index/` (snapshot schema 4: `snapshot.json` and one packed
 * vector file). Only `prepare` uses it, to migrate those vectors into the
 * committed store (src/vectors.ts) without a provider call; nothing writes it.
 */
export type LegacyChunk = Chunk & { vector: string; vectorHash: string };
export type LegacyItem = Item & { vector: string; vectorHash: string };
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
  chunks: LegacyChunk[];
  items: LegacyItem[];
  sources: SourceDocument[];
  lexical: LexicalIndex;
  itemLexical: LexicalIndex;
  vectorPack?: VectorPack;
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
    if (v[key] !== expected[key]) throw new AppError('INDEX_INVALID', { reason: 'incompatible' });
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
function parseSources(value: unknown, chunks: LegacyChunk[], count: number): SourceDocument[] {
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
  if (v.schemaVersion !== SCHEMA_VERSION)
    throw new AppError('INDEX_INVALID', { reason: 'incompatible' });
  if (v.project !== config.project) throw new AppError('INDEX_INVALID', { reason: 'incompatible' });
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
  const chunks: LegacyChunk[] = [];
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
  const items: LegacyItem[] = [];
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
export function readSnapshot(root: string, config: Config): Snapshot {
  try {
    directory(join(root, '.agent'));
    directory(indexPath(root));
    const bytes = timed('snapshot read', () => readBytes(join(indexPath(root), 'snapshot.json')));
    const value = timed('snapshot JSON.parse', () => JSON.parse(bytes.toString('utf8')));
    return timed('snapshot validate', () => parseSnapshot(value, config));
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (missing(error)) throw new AppError('INDEX_INVALID', { reason: 'missing' });
    throw new AppError('INDEX_INVALID', {
      reason: error instanceof SyntaxError ? 'snapshot_malformed' : 'snapshot_unreadable',
    });
  }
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
/**
 * The vectors of the v0.1.19 index, if one is there, by their key in the
 * committed store under `profile`: the published snapshot's pack and any staged
 * vector of an interrupted run. An unreadable, invalid or incompatible index
 * gives what it can (often nothing); `prepare` then embeds as usual.
 */
export function legacyVectors(root: string, config: Config, profile: Profile) {
  const vectors = new Map<string, Float32Array>();
  try {
    lstatSync(indexPath(root));
  } catch {
    return { present: false, vectors };
  }
  try {
    const snapshot = readSnapshot(root, config);
    const loaded = loadVectors(root, snapshot, true);
    for (const unit of [...snapshot.chunks, ...snapshot.items]) {
      const values = loaded.vectors.get(unit.vector);
      if (values) vectors.set(vectorKey(profile, unit.chunkHash), values);
    }
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
  }
  try {
    for (const receipt of cacheReceipts(root, config)) {
      const key = vectorKey(profile, receipt.chunkHash);
      if (!vectors.has(key)) vectors.set(key, readVector(root, receipt));
    }
  } catch {
    /* Staged vectors are an extra; without them, those passages are embedded. */
  }
  return { present: true, vectors };
}
/**
 * Source paths of the v0.1.19 snapshot, read leniently: a snapshot another
 * profile or project wrote still shows which documents it held, so a source
 * root missing during migration is caught before the old index is deleted.
 */
export function legacySources(root: string): string[] {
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
/** Deletes the v0.1.19 index folder once its vectors are in the committed store. */
export function removeLegacyIndex(root: string): boolean {
  try {
    if (!lstatSync(indexPath(root)).isDirectory()) return false;
    // rmSync removes symlinks inside without following them.
    rmSync(indexPath(root), { recursive: true });
    return true;
  } catch {
    return false;
  }
}
