import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { sourcesOf, type Config } from '@/src/config';
import { compareUtf8, scanSources } from '@/src/chunks';
import { IndexCache, noteDigest, type CachedParts } from '@/src/index-cache';
import {
  buildLexical,
  decodeLexical,
  encodeLexical,
  itemLexicalView,
  type LexicalIndex,
} from '@/src/lexical';
import { timed } from '@/src/timings';
import type { Index, Profile, StoredChunk, StoredItem } from '@/src/store';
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
 * marker, and builds both BM25 indexes. Writes nothing in the repository.
 *
 * With `cacheDirectory` (src/index-cache.ts), a build of the same notes, store
 * and settings, from any worktree, is read from the derived index cache
 * instead, and a new build is saved there. The result is the same either way;
 * only `stats.buildMs` differs.
 */
export function buildIndex(
  root: string,
  config: Config,
  options: ReadOptions & { cacheDirectory?: string | null } = {},
): Built {
  const { cacheDirectory = null, ...read } = options;
  const started = performance.now();
  const profile = activeProfile(config.embedding.model);
  const cache =
    cacheDirectory === null ? null : new IndexCache(cacheDirectory, root, config, profile);
  const before = cache && timed('index cache key', () => cache.fingerprint());
  if (cache && before) {
    const parts = timed('index cache', () =>
      cache.load(before, (keys) => readStore(root, profile, keys, read)),
    );
    if (parts) {
      try {
        return assemble(config, profile, parts, started, (chunks, items) => ({
          lexical: decodeLexical(parts.lexical, chunks),
          itemLexical: decodeLexical(parts.itemLexical, items.map(itemLexicalView)),
        }));
      } catch {
        // A damaged entry: build as if there were none.
      }
    }
  }
  const notes = noteDigest();
  const scanned = timed('scan', () =>
    scanSources(
      root,
      config.project,
      config.embedding.model,
      undefined,
      sourcesOf(config),
      notes.add,
    ),
  );
  const keyed = <T extends { chunkHash: string }>(unit: T) => ({
    ...unit,
    vector: vectorKey(profile, unit.chunkHash),
  });
  const chunks: StoredChunk[] = scanned.chunks.map(keyed);
  const items: StoredItem[] = scanned.items.map(keyed);
  const store = timed('vectors', () =>
    readStore(
      root,
      profile,
      [...chunks, ...items].map((unit) => unit.vector),
      read,
    ),
  );
  // The file status is for `prepare`'s reuse of unchanged files; an index has no use for it.
  const sources = scanned.sources.map(({ stat: _stat, ...source }) => source);
  const built = assemble(
    config,
    profile,
    { sources, chunks, items, store },
    started,
    (kept, keptItems) => ({
      lexical: timed('lexical', () => buildLexical(kept)),
      itemLexical: timed('item lexical', () => buildLexical(keptItems.map(itemLexicalView))),
    }),
  );
  if (cache && before) {
    const after = cache.after(notes.digest());
    // Saved only when the build read the content the key describes, every file of it.
    if (after && after.key === before.key && after.files === before.files && !store.unreadable)
      timed('index cache save', () =>
        cache.save(
          { ...before, racy: before.racy || after.racy },
          {
            sources,
            chunks,
            items,
            store,
            lexical: encodeLexical(built.index.lexical, built.index.chunks),
            itemLexical: encodeLexical(
              built.index.itemLexical,
              built.index.items.map(itemLexicalView),
            ),
          },
        ),
      );
  }
  built.stats.buildMs = Math.round(performance.now() - started);
  return built;
}

/** The index from every unit and the store's answer for their keys. */
function assemble(
  config: Config,
  profile: Profile,
  parts: Pick<CachedParts, 'sources' | 'chunks' | 'items' | 'store'>,
  started: number,
  lexicalFor: (
    chunks: StoredChunk[],
    items: StoredItem[],
  ) => { lexical: LexicalIndex; itemLexical: LexicalIndex },
): Built {
  const { chunks, items, store } = parts;
  // A unit the provider cannot embed leaves out its whole document, as prepare does.
  const skipped = new Map<string, SkipReason>();
  for (const unit of [...chunks, ...items]) {
    if (store.vectors.has(unit.vector) || skipped.has(unit.source)) continue;
    const reason = store.skips.get(unit.vector);
    if (reason) skipped.set(unit.source, reason);
  }
  const kept = (unit: { source: string }) => !skipped.has(unit.source);
  const keptChunks = chunks.filter(kept);
  const keptItems = items.filter(kept);
  const sources = parts.sources.filter((source) => kept(source));
  const { lexical, itemLexical } = lexicalFor(keptChunks, keptItems);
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
