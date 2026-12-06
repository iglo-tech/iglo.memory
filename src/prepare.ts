import type { Config } from '@/src/config';
import { compareUtf8, scanSources, formattedInput, type Chunk, type Item } from '@/src/chunks';
import { embed, validVector } from '@/src/embedding';
import { budgetFor } from '@/src/token-budget';
import { DEFAULT_MODEL, sourcesOf as configuredSources } from '@/src/config';
import { requireCredential } from '@/src/credentials';
import { AppError } from '@/src/errors';
import { withIndexLock } from '@/src/lock';
import { costSince, PaidCache, usd } from '@/src/paid-cache';
import { DEFAULT_PREPARE_CAP_USD, embeddingTokenPrice } from '@/src/pricing';
import { timed } from '@/src/timings';
import { legacySources, legacyVectors, removeLegacyIndex } from '@/src/legacy-index';
import { RESPONSE_VERSION } from '@/src/store';
import {
  activeProfile,
  checkRoots,
  collect,
  ensureGitattributes,
  ensureProfile,
  readStore,
  vectorKey,
  writeRootMarkers,
  writeSkip,
  writeVector,
  type SkipReason,
} from '@/src/vectors';

export type Progress = (message: string) => void;
export type { SkipReason };
export type PrepareOptions = {
  /** Paid-call cache and meter. Without one, calls are metered but not cached. */
  cache?: PaidCache;
  /** Provider transport under the cache; tests replace it. */
  fetch?: typeof fetch;
  /** Most the uncached remainder may be estimated to cost, in USD. */
  capUsd?: number;
  /** Whether `root` is a Git worktree; outside Git `.gitattributes` is not touched. Default true. */
  git?: boolean;
};
/**
 * Statuses that mean the provider refused the input itself, not the request.
 * A 403 whose reply says a moderated model flagged the input counts too.
 */
const REJECTED = new Set([400, 413, 422]);

// Progress is for people at a terminal; agents and cron get silence on stderr.
export function terminalProgress(stream: {
  isTTY?: boolean;
  write(text: string): unknown;
}): Progress {
  return stream.isTTY ? (message) => void stream.write(message + '\n') : () => {};
}

/**
 * Brings the committed vector store (src/vectors.ts) up to date with the
 * notes: every unit's vector is reused from the store, migrated from a
 * v0.1.19 index, taken from the paid-call cache or embedded, and written as
 * its own file; units the provider cannot embed get a skip marker. Then the
 * root markers are recorded and `gc` runs. The only command that writes
 * the store.
 */
export async function prepare(
  root: string,
  config: Config,
  embedding = embed,
  credential = requireCredential,
  progress: Progress = () => {},
  options: PrepareOptions = {},
) {
  return withIndexLock(root, async () => {
    const model = config.embedding.model;
    const profile = activeProfile(model);
    const roots = configuredSources(config);
    const sources = timed('scan', () => scanSources(root, config.project, model, undefined, roots));
    // Git does not keep empty folders, so a missing root is often just empty. It is an
    // error only when the store recorded notes in it (their vectors would be deleted).
    checkRoots(root, profile, sources.missing);
    // Before the first migration there are no root markers: the v0.1.19 snapshot's
    // documents guard its roots, or migration would delete their only vectors.
    const published = sources.missing.length ? legacySources(root) : [];
    const lost = sources.missing.filter((dir) =>
      published.some((path) => path.startsWith(dir + '/')),
    );
    if (lost.length) throw new AppError('SOURCE_MISSING', { paths: lost });
    ensureProfile(root, profile);
    const units = [...sources.chunks, ...sources.items];
    const keyOf = (unit: Chunk | Item) => vectorKey(profile, unit.chunkHash);
    const wanted = new Map<string, Chunk | Item>();
    for (const unit of units) if (!wanted.has(keyOf(unit))) wanted.set(keyOf(unit), unit);
    const store = timed('vectors', () => readStore(root, profile, wanted.keys()));
    const reusedVectors = [...wanted.keys()].filter((key) => store.vectors.has(key)).length;
    let dimensions = store.dimensions;
    let written = 0;
    const save = (key: string, values: ArrayLike<number>) => {
      writeVector(root, profile, key, values);
      written++;
      const copy = Float32Array.from(values);
      store.vectors.set(key, { values: copy, norm: 0 });
    };
    // The v0.1.19 index, migrated without a provider call.
    const legacy = timed('legacy', () => legacyVectors(root, config, profile));
    let migratedFromV4 = 0;
    for (const [key, values] of legacy.vectors) {
      if (!wanted.has(key) || store.vectors.has(key)) continue;
      if (dimensions !== null && values.length !== dimensions) continue;
      save(key, values);
      dimensions ??= values.length;
      migratedFromV4++;
    }
    if (migratedFromV4)
      progress(
        `Moved ${migratedFromV4} vectors from .agent/memory-index to .agent/memory-vectors.`,
      );
    // Documents left out, with why. A stored skip marker is honored: it is not retried.
    const skipped = new Map<string, SkipReason>();
    const sourcesOf = new Map<string, Set<string>>();
    for (const unit of units) {
      const key = keyOf(unit);
      const set = sourcesOf.get(key) ?? new Set();
      set.add(unit.source);
      sourcesOf.set(key, set);
    }
    for (const [key, reason] of store.skips)
      if (!store.vectors.has(key))
        for (const source of sourcesOf.get(key) ?? [])
          if (!skipped.has(source)) skipped.set(source, reason);
    const newSkips = new Map<string, SkipReason>();
    const skip = (key: string, reason: SkipReason) => {
      newSkips.set(key, reason);
      for (const source of sourcesOf.get(key) ?? [])
        if (!skipped.has(source)) skipped.set(source, reason);
    };
    const pending = [...wanted]
      .filter(([key, unit]) => !store.vectors.has(key) && !skipped.has(unit.source))
      .map(([, unit]) => unit);
    const budget = budgetFor(model);
    const meter = options.cache ?? new PaidCache(null);
    const request = meter.fetch(options.fetch ?? fetch);
    const mark = meter.mark();
    const capUsd = options.capUsd ?? DEFAULT_PREPARE_CAP_USD;
    const inputs = new Map(
      pending.map((unit) => [formattedInput(config.project, unit, model), unit]),
    );
    const unitOf = (input: string) => inputs.get(input)!;
    const left = (input: string) => !skipped.has(unitOf(input).source);
    // Preflight. Nothing below spends until every input is classified (store,
    // cache or paid), token-counted against the model limit and priced.
    const fromCache = new Map<string, number[]>();
    const uncached: string[] = [];
    let known = model === DEFAULT_MODEL ? 4096 : (dimensions ?? undefined);
    for (const input of inputs.keys()) {
      const vector = meter.readVector(model, null, input, known);
      if (vector) {
        known ??= vector.length;
        fromCache.set(input, vector);
      } else uncached.push(input);
    }
    const counts = new Map<string, number>();
    for (const input of uncached) {
      const tokens = budget.count(input);
      if (tokens > budget.limit) {
        skip(keyOf(unitOf(input)), 'input_too_large');
        progress(
          `Skipping ${unitOf(input).source}: a passage exceeds the embedding model input limit.`,
        );
      }
      counts.set(input, tokens);
    }
    const paid = uncached.filter(left);
    const tokens = paid.reduce((sum, input) => sum + counts.get(input)!, 0);
    const estimatedUsd = usd(tokens * embeddingTokenPrice(model));
    progress(
      `Scanned ${sources.documents} documents: ${sources.chunks.length} chunks and ${sources.items.length} list items, ${reusedVectors} vectors reused from .agent/memory-vectors, ${migratedFromV4} moved from .agent/memory-index, ${fromCache.size} from the cache, ${paid.length} to embed (${tokens} tokens, estimated $${estimatedUsd.toFixed(6)}, cap $${capUsd}).`,
    );
    if (estimatedUsd > capUsd)
      throw new AppError('COST_CAP_EXCEEDED', {
        estimatedUsd,
        capUsd,
        inputs: paid.length,
        tokens,
      });
    // Resolve credentials only when there is actual remote work.
    const key = paid.length ? credential() : '';
    let cachedVectors = 0;
    for (const [input, vector] of fromCache) {
      if (!left(input)) continue;
      dimensions ??= vector.length;
      save(keyOf(unitOf(input)), validVector(vector, dimensions));
      cachedVectors++;
    }
    meter.stats.embedding.cached += cachedVectors;
    // A batch the provider rejects as invalid input is split until the rejected
    // input is isolated; its document is skipped and reported, the rest proceed.
    // That needs proof the provider accepts other inputs in this run: while it
    // has accepted none, a third rejected input, or rejection of everything,
    // is a provider failure, and no skip marker is written.
    let acceptedInputs = 0;
    const rejectedSources = new Set<string>();
    let rejectedInputs = 0;
    const rejected: string[] = [];
    const providerFailure = () => acceptedInputs === 0 && rejectedInputs > 0;
    const blocked = () =>
      new AppError('EMBEDDING_FAILED', {
        stage: 'embedding',
        reason: 'provider_rejected',
        sources: [...rejectedSources].sort(compareUtf8),
      });
    const embedIsolated = async (batch: string[]): Promise<(number[] | null)[]> => {
      try {
        const values = await embedding(batch, model, key, dimensions ?? undefined, request);
        if (values.length !== batch.length)
          throw new AppError('EMBEDDING_FAILED', {
            stage: 'embedding',
            reason: 'invalid_response',
          });
        acceptedInputs += values.length;
        return values;
      } catch (error) {
        if (
          !(error instanceof AppError) ||
          error.code !== 'EMBEDDING_FAILED' ||
          !(REJECTED.has(error.status ?? 0) || error.details?.reason === 'input_flagged')
        )
          throw error;
        if (batch.length === 1) {
          rejectedInputs++;
          rejectedSources.add(unitOf(batch[0]!).source);
          if (providerFailure() && rejectedInputs >= 3) throw blocked();
          return [null];
        }
        const half = Math.ceil(batch.length / 2);
        return [
          ...(await embedIsolated(batch.slice(0, half))),
          ...(await embedIsolated(batch.slice(half))),
        ];
      }
    };
    let embeddedVectors = 0;
    for (const inputBatch of budget.batches(paid)) {
      const batch = inputBatch.filter(left);
      if (!batch.length) continue;
      const values = await embedIsolated(batch);
      const expected = model === DEFAULT_MODEL ? 4096 : (dimensions ?? undefined);
      const accepted: [string, number[]][] = [];
      batch.forEach((input, index) => {
        const value = values[index];
        if (!value) {
          rejected.push(input);
          skipped.set(unitOf(input).source, 'provider_rejected');
          progress(`Skipping ${unitOf(input).source}: the provider rejected one of its passages.`);
        } else accepted.push([input, validVector(value, expected)]);
      });
      if (!accepted.length) continue;
      dimensions ??= accepted[0]![1].length;
      for (const [, value] of accepted) validVector(value, dimensions);
      // Written at once, so an interrupted run keeps what it paid for.
      for (const [input, value] of accepted) save(keyOf(unitOf(input)), value);
      embeddedVectors += accepted.length;
      progress(`Embedded ${embeddedVectors} of ${paid.length} passages.`);
    }
    if (providerFailure()) throw blocked();
    for (const input of rejected) skip(keyOf(unitOf(input)), 'provider_rejected');
    for (const [key, reason] of newSkips) writeSkip(root, profile, key, reason);
    const kept = <T extends { source: string }>(unit: T) => !skipped.has(unit.source);
    const perRoot = new Map(roots.map((path) => [path, 0]));
    for (const unit of units) {
      const path = roots.find((path) => unit.source.startsWith(path + '/'));
      if (path !== undefined) perRoot.set(path, perRoot.get(path)! + 1);
    }
    writeRootMarkers(root, profile, perRoot, sources.missing);
    if (options.git ?? true)
      try {
        ensureGitattributes(root, progress);
      } catch {
        /* Only a convenience for diffs: init reports it when it fails. */
      }
    const { removed } = timed('gc', () => collect(root, profile, new Set(wanted.keys())));
    if (legacy.present && removeLegacyIndex(root))
      progress(
        'Removed .agent/memory-index (v0.1.19); commit .agent/memory-vectors with your notes.',
      );
    const spent = costSince(meter, mark);
    return {
      responseVersion: RESPONSE_VERSION,
      project: config.project,
      documents: sources.sources.filter(kept).length,
      chunks: sources.chunks.filter(kept).length,
      items: sources.items.filter(kept).length,
      written,
      removed,
      migratedFromV4,
      reusedVectors,
      cachedVectors,
      embeddedVectors,
      skippedDocuments: [...skipped]
        .map(([source, reason]) => ({ source, reason }))
        .sort((a, b) => compareUtf8(a.source, b.source)),
      cost: {
        estimatedUsd,
        capUsd,
        spentUsd: spent.spentUsd,
        requests: spent.calls.embedding.requests,
        unknownCostRequests: spent.unknownCostRequests,
      },
    };
  });
}
