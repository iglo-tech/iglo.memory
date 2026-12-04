import {
  closeSync,
  constants,
  fstatSync,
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
  formattedInput,
  sha256,
  type Chunk,
  type Item,
  type SourceDocument,
} from '@/src/chunks';
import { budgetFor, DOCUMENT_FORMAT } from '@/src/token-budget';
import { validateLexical, type LexicalIndex } from '@/src/lexical';
import { BASE_URL } from '@/src/embedding';
import { AppError } from '@/src/errors';
import { atomicWrite, directory, exists, missing, readBytes, record } from '@/src/files';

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
 */
export const SCHEMA_VERSION = 3;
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
};
export type Receipt = {
  schemaVersion?: 2;
  profile: Profile;
  chunkHash: string;
  vector: string;
  vectorHash: string;
};
export const indexPath = (root: string) => join(root, '.agent', 'memory-index');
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
          Array.from(span.text).length !== span.end - span.start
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
    const source = {
      source: item.source,
      sourceHash: item.sourceHash,
      length: item.length,
      lineStarts,
      spans,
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
      Array.from(item.text).length !== item.end - item.start ||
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
    if (
      chunk.chunkHash !==
        'sha256:' + sha256(formattedInput(config.project, chunk, config.embedding.model)) ||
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
  }
  if (chunks.length && profile.dimensions === null) throw new AppError('INDEX_INVALID');
  const sources = parseSources(v.sources, chunks, v.documents);
  const lexical = validateLexical(v.lexical, chunks);
  const derived = chunks.flatMap((chunk) =>
    chunkItems(config.project, chunk, config.embedding.model),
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
  const itemLexical = validateLexical(v.itemLexical, items);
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
  };
}
/** The stored form: items keep only what cannot be derived from their passage. */
export function serializeSnapshot(snapshot: Snapshot): string {
  return JSON.stringify({
    ...snapshot,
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
    return parseSnapshot(
      JSON.parse(readBytes(join(indexPath(root), 'snapshot.json')).toString('utf8')),
      config,
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (missing(error)) throw new AppError('INDEX_NOT_READY');
    throw new AppError('INDEX_INVALID');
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
export function vectorBytes(vector: number[]): Buffer {
  const bytes = Buffer.alloc(vector.length * 4);
  vector.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return bytes;
}
const littleEndian = endianness() === 'LE';
/**
 * Reads one vector file into `values`, checks its size, digest and values, and
 * returns its norm. The caller validates the vectors directory.
 */
function readVectorInto(path: string, vectorHash: string, values: Float32Array): number {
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
  if ('sha256:' + sha256(bytes) !== vectorHash) throw new AppError('INDEX_INVALID');
  if (!littleEndian) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    for (let i = 0; i < values.length; i++) values[i] = view.getFloat32(i * 4, true);
  }
  // A non-finite value makes the sum non-finite; float32 squares cannot overflow a
  // double. A zero sum means every value is zero, and float32 subnormals square to
  // nonzero doubles.
  let sumSquares = 0;
  for (let i = 0; i < values.length; i++) sumSquares += values[i]! * values[i]!;
  if (!Number.isFinite(sumSquares) || sumSquares === 0) throw new AppError('INDEX_INVALID');
  return Math.sqrt(sumSquares);
}
function vectorPath(root: string, name: string) {
  return join(indexPath(root), 'vectors', name);
}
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
export function loadVectors(root: string, snapshot: Snapshot, allowMissing = false) {
  const vectors = new Map<string, Float32Array>();
  const absent = new Set<string>();
  const norms = new Map<string, number>();
  const hashes = new Map<string, string>();
  for (const unit of [...snapshot.chunks, ...snapshot.items])
    hashes.set(unit.vector, unit.vectorHash);
  if (!hashes.size) return { vectors, norms, missingVectors: 0 };
  const dimensions = snapshot.profile.dimensions!;
  // Vectors are views into blocks of up to 1024 vectors, not one allocation each.
  let storage = new Float32Array(0);
  let slot = 0;
  try {
    directory(join(indexPath(root), 'vectors'));
  } catch (error) {
    if (!(allowMissing && missing(error))) throw new AppError('INDEX_INVALID');
    return { vectors, norms, missingVectors: hashes.size };
  }
  for (const [name, vectorHash] of hashes) {
    if (slot * dimensions === storage.length) {
      storage = new Float32Array(
        Math.min(1024, hashes.size - vectors.size - absent.size) * dimensions,
      );
      slot = 0;
    }
    const values = storage.subarray(slot * dimensions, (slot + 1) * dimensions);
    try {
      norms.set(name, readVectorInto(vectorPath(root, name), vectorHash, values));
      vectors.set(name, values);
      slot++;
    } catch (error) {
      if (allowMissing && missing(error)) absent.add(name);
      else throw new AppError('INDEX_INVALID');
    }
  }
  return { vectors, norms, missingVectors: absent.size };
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
export function saveVector(
  root: string,
  profile: Profile,
  chunkHash: string,
  values: number[],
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
export function publish(root: string, snapshot: Snapshot, config: Config) {
  const stored = serializeSnapshot(snapshot);
  parseSnapshot(JSON.parse(stored), config);
  loadVectors(root, snapshot);
  try {
    atomicWrite(join(indexPath(root), 'snapshot.json'), stored + '\n');
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
}
export function collect(root: string, snapshot: Snapshot) {
  loadVectors(root, snapshot);
  const retained = new Set([...snapshot.chunks, ...snapshot.items].map((unit) => unit.vector));
  let removed = 0;
  const path = join(indexPath(root), 'vectors');
  if (!exists(path)) return { project: snapshot.project, removedVectors: 0, retainedVectors: 0 };
  try {
    directory(path);
    for (const name of readdirSync(path)) {
      const match = /^(sha256-[a-f0-9]{64}\.f32)(\.json)?$/.exec(name);
      if (!match || retained.has(match[1]!)) continue;
      // Unlink never follows the final symlink; unknown files and sources remain untouched.
      unlinkSync(join(path, name));
      if (!match[2]) removed++;
    }
  } catch {
    throw new AppError('INDEX_WRITE_FAILED');
  }
  return { project: snapshot.project, removedVectors: removed, retainedVectors: retained.size };
}
