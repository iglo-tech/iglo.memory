import { endianness } from 'node:os';
import { CHUNKER, sha256, type Chunk, type Item, type SourceDocument } from '@/src/chunks';
import type { Metadata } from '@/src/frontmatter';
import { budgetFor, DOCUMENT_FORMAT } from '@/src/token-budget';
import type { LexicalIndex } from '@/src/lexical';
import { BASE_URL } from '@/src/embedding';
import { AppError } from '@/src/errors';

/** The version of every command's JSON output (docs/how-it-works.md, "Output"). */
export const RESPONSE_VERSION = 3;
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
/** A passage with the key of its vector file (src/vectors.ts, `vectorKey`). */
export type StoredChunk = Chunk & { vector: string };
export type StoredItem = Item & { vector: string };
/**
 * The searchable index, built in memory from the notes at startup
 * (src/build-index.ts): the passages and items of every document that is not
 * skipped, their BM25 indexes, and the active embedding profile. Nothing of it
 * is stored; the vectors are read beside it from the committed store.
 */
export type Index = {
  project: string;
  profile: Profile;
  documents: number;
  sources: SourceDocument[];
  chunks: StoredChunk[];
  items: StoredItem[];
  lexical: LexicalIndex;
  itemLexical: LexicalIndex;
};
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
/**
 * The frontmatter metadata of each passage's note, as a field to spread into a
 * search result or a `get` passage: none when the note has none.
 */
export function metadataFields(snapshot: Pick<Index, 'sources'>) {
  const bySource = new Map(snapshot.sources.map((source) => [source.source, source.metadata]));
  return (chunk: Pick<Chunk, 'source'>): { metadata?: Metadata } => {
    const metadata = bySource.get(chunk.source);
    return metadata ? { metadata } : {};
  };
}
export function vectorBytes(vector: ArrayLike<number>): Buffer {
  const bytes = Buffer.alloc(vector.length * 4);
  for (let index = 0; index < vector.length; index++) bytes.writeFloatLE(vector[index]!, index * 4);
  return bytes;
}
const littleEndian = endianness() === 'LE';
/** The little-endian bytes of `values`, without a copy on little-endian hosts. */
export function floatBytes(values: Float32Array): Uint8Array {
  return littleEndian
    ? new Uint8Array(values.buffer, values.byteOffset, values.byteLength)
    : vectorBytes(values);
}
/** The norm of a stored vector, which must be finite and not all zero. */
export function checkedNorm(values: Float32Array): number {
  // A non-finite value makes the sum non-finite; float32 squares cannot overflow a
  // double. A zero sum means every value is zero, and float32 subnormals square to
  // nonzero doubles.
  let sumSquares = 0;
  for (let i = 0; i < values.length; i++) sumSquares += values[i]! * values[i]!;
  if (!Number.isFinite(sumSquares) || sumSquares === 0) throw new AppError('INDEX_INVALID');
  return Math.sqrt(sumSquares);
}
