import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { sourcesOf, type Config } from '@/src/config';
import { compareUtf8, scanSources } from '@/src/chunks';
import { buildLexical, itemLexicalView } from '@/src/lexical';
import { timed } from '@/src/timings';
import type { Index, StoredChunk, StoredItem } from '@/src/store';
import {
  activeProfile,
  layoutPath,
  profileShort,
  readStore,
  vectorKey,
  type ReadOptions,
  type SkipReason,
} from '@/src/vectors';

/**
 * What a command reports about the index it built (`index` in `search` and
 * `status`). Counts are of distinct vector keys. `vectors`: keys with a valid
 * committed vector file. `unembedded`: keys of indexed documents with none,
 * after `search` filled what it could from the paid-call cache or the provider
 * (`autoEmbedded`). `skipped`: documents left out because one of their units
 * has a skip marker. `invalid`: repository-relative paths of vector files and
 * markers that failed their checks (ignored; `gc` deletes them), at most 20.
 */
export type IndexStats = {
  vectors: number;
  unembedded: number;
  autoEmbedded: number;
  skipped: number;
  invalid: string[];
  buildMs: number;
  profile: string;
};
const INVALID_LIMIT = 20;
export type Built = {
  index: Index;
  /** Vector values by key, for every indexed key that has one. */
  vectors: Map<string, Float32Array>;
  norms: Map<string, number>;
  /** The vector length: fixed by the profile, else that of the stored vectors. */
  dimensions: number | null;
  /** One unit per indexed key without a vector, to embed it from. */
  pending: Map<string, StoredChunk | StoredItem>;
  skippedDocuments: { source: string; reason: SkipReason }[];
  stats: IndexStats;
};

/**
 * Builds the searchable index from the notes at startup (docs/how-it-works.md,
 * "Index"): scans and chunks every Markdown file, reads the committed vectors
 * of the resulting units (src/vectors.ts), leaves out documents with a skip
 * marker, and builds both BM25 indexes. Reads only; writes nothing.
 */
export function buildIndex(root: string, config: Config, options: ReadOptions = {}): Built {
  const started = performance.now();
  const model = config.embedding.model;
  const profile = activeProfile(model);
  const scanned = timed('scan', () =>
    scanSources(root, config.project, model, undefined, sourcesOf(config)),
  );
  const keyed = <T extends { chunkHash: string }>(unit: T) => ({
    ...unit,
    vector: vectorKey(profile, unit.chunkHash),
  });
  const chunks: StoredChunk[] = scanned.chunks.map(keyed);
  const items: StoredItem[] = scanned.items.map(keyed);
  const units = [...chunks, ...items];
  const store = timed('vectors', () =>
    readStore(
      root,
      profile,
      units.map((unit) => unit.vector),
      options,
    ),
  );
  // A unit the provider cannot embed leaves out its whole document, as prepare does.
  const skipped = new Map<string, SkipReason>();
  for (const unit of units) {
    if (store.vectors.has(unit.vector) || skipped.has(unit.source)) continue;
    const reason = store.skips.get(unit.vector);
    if (reason) skipped.set(unit.source, reason);
  }
  const kept = (unit: { source: string }) => !skipped.has(unit.source);
  const keptChunks = chunks.filter(kept);
  const keptItems = items.filter(kept);
  const sources = scanned.sources.filter((source) => kept(source));
  const lexical = timed('lexical', () => buildLexical(keptChunks));
  const itemLexical = timed('item lexical', () => buildLexical(keptItems.map(itemLexicalView)));
  const vectors = new Map<string, Float32Array>();
  const norms = new Map<string, number>();
  const pending = new Map<string, StoredChunk | StoredItem>();
  for (const unit of [...keptChunks, ...keptItems]) {
    const stored = store.vectors.get(unit.vector);
    if (stored) {
      vectors.set(unit.vector, stored.values);
      norms.set(unit.vector, stored.norm);
    } else if (!pending.has(unit.vector)) pending.set(unit.vector, unit);
  }
  return {
    index: {
      project: config.project,
      profile,
      documents: sources.length,
      sources,
      chunks: keptChunks,
      items: keptItems,
      lexical,
      itemLexical,
    },
    vectors,
    norms,
    dimensions: store.dimensions,
    pending,
    skippedDocuments: [...skipped]
      .map(([source, reason]) => ({ source, reason }))
      .sort((a, b) => compareUtf8(a.source, b.source)),
    stats: {
      vectors: vectors.size,
      unembedded: pending.size,
      autoEmbedded: 0,
      skipped: skipped.size,
      invalid: store.invalid.slice(0, INVALID_LIMIT),
      buildMs: Math.round(performance.now() - started),
      profile: profile.profile,
    },
  };
}

/**
 * Whether the store may hold vectors of this model: its profile folder has a
 * bucket folder (an empty store from `prepare` without notes has none). Read
 * without the lock and without validation, only to decide whether search
 * sends the question's embedding before building the index.
 */
export function mayHoldVectors(root: string, model: string): boolean {
  try {
    const folder = join(layoutPath(root), profileShort(activeProfile(model)));
    return lstatSync(folder).isDirectory() && readdirSync(folder).some((name) => BUCKET.test(name));
  } catch {
    return false;
  }
}
const BUCKET = /^[a-f0-9]{2}$/;
