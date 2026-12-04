import type { Config } from '@/src/config';
import { compareUtf8, scanSources, formattedInput } from '@/src/chunks';
import { embed, validVector } from '@/src/embedding';
import { budgetFor } from '@/src/token-budget';
import { buildLexical, itemLexicalView } from '@/src/lexical';
import { DEFAULT_MODEL } from '@/src/config';
import { requireCredential } from '@/src/credentials';
import { AppError } from '@/src/errors';
import { withIndexLock } from '@/src/lock';
import { costSince, PaidCache, usd } from '@/src/paid-cache';
import { DEFAULT_PREPARE_CAP_USD, embeddingTokenPrice } from '@/src/pricing';
import { timed } from '@/src/timings';
import {
  ensureIndex,
  loadVectors,
  packOrder,
  readSnapshot,
  settle,
  cacheReceipts,
  readVector,
  saveVector,
  profileFor,
  publish,
  publishedSources,
  scanClock,
  SCANNER,
  storedSources,
  SCHEMA_VERSION,
  type Receipt,
  type Snapshot,
} from '@/src/store';

export type Progress = (message: string) => void;
export type SkipReason = 'input_too_large' | 'provider_rejected';
export type PrepareOptions = {
  /** Paid-call cache and meter. Without one, calls are metered but not cached. */
  cache?: PaidCache;
  /** Provider transport under the cache; tests replace it. */
  fetch?: typeof fetch;
  /** Most the uncached remainder may be estimated to cost, in USD. */
  capUsd?: number;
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

export async function prepare(
  root: string,
  config: Config,
  embedding = embed,
  credential = requireCredential,
  progress: Progress = () => {},
  options: PrepareOptions = {},
) {
  return withIndexLock(root, async () => {
    ensureIndex(root);
    let dimensions: number | null = null;
    let old: Snapshot | undefined;
    // Why the previous index could not be reused as it was; reported in `rebuilt`.
    let rebuilt: 'invalid' | 'incompatible' | null = null;
    // Read before the scan, which reuses its unchanged sources; reported after it.
    try {
      old = readSnapshot(root, config);
      dimensions = old.profile.dimensions;
    } catch (error) {
      /* Explicit prepare repairs invalid/incompatible data. */
      if (error instanceof AppError && error.code === 'INDEX_INCOMPATIBLE')
        rebuilt = 'incompatible';
      else if (!(error instanceof AppError && error.code === 'INDEX_NOT_READY'))
        rebuilt = 'invalid';
    }
    // Taken before the scan: a file changed after this is never recorded as settled.
    const racyAfter = scanClock(root);
    const sources = timed('scan', () =>
      scanSources(root, config.project, config.embedding.model, {
        previous: old ? storedSources(old) : new Map(),
        racyAfter,
      }),
    );
    // Git does not keep empty folders, so a missing root is often just empty. It is an
    // error only when the published snapshot holds documents from it (they would vanish).
    const published = sources.missing.length ? publishedSources(root) : [];
    if (sources.missing.some((dir) => published.some((path) => path.startsWith(dir + '/'))))
      throw new AppError('SOURCE_MISSING');
    if (rebuilt === 'incompatible')
      progress(
        'The index was prepared by an older version or with other settings: rebuilding it. Stored vectors of unchanged passages are reused.',
      );
    else if (rebuilt === 'invalid') progress('The index is damaged: rebuilding it from the notes.');
    // The previous snapshot's pack. A missing or damaged one only costs reuse.
    let packed = new Map<string, Float32Array>();
    if (old)
      try {
        const loaded = timed('vectors', () => loadVectors(root, old!, true));
        packed = loaded.vectors;
        if (loaded.missingVectors) rebuilt = 'invalid';
      } catch {
        /* Re-embed what it held. */
        rebuilt = 'invalid';
        progress('The vector pack is damaged: re-embedding what is not cached.');
      }
    const candidates = [
      ...(old ? [...old.chunks, ...old.items] : []).map((unit) => ({
        ...unit,
        profile: old!.profile,
      })),
      ...timed('receipts', () => cacheReceipts(root, config)),
    ];
    const units = [...sources.chunks, ...sources.items];
    const wanted = new Map(units.map((unit) => [unit.chunkHash, unit]));
    const reused = new Map<string, Receipt>();
    // The values of every vector the new snapshot will pack, by vector name.
    const packing = new Map<string, Float32Array>();
    for (const receipt of candidates) {
      if (
        !wanted.has(receipt.chunkHash) ||
        reused.has(receipt.chunkHash) ||
        (dimensions !== null && dimensions !== receipt.profile.dimensions)
      )
        continue;
      try {
        packing.set(receipt.vector, packed.get(receipt.vector) ?? readVector(root, receipt));
        dimensions ??= receipt.profile.dimensions;
        reused.set(receipt.chunkHash, receipt);
      } catch {
        /* Re-embed missing/corrupt cache files. */
      }
    }
    const pending = [...wanted.values()].filter((chunk) => !reused.has(chunk.chunkHash));
    const receipts = new Map(reused);
    const model = config.embedding.model;
    const budget = budgetFor(model);
    const meter = options.cache ?? new PaidCache(null);
    const request = meter.fetch(options.fetch ?? fetch);
    const mark = meter.mark();
    const capUsd = options.capUsd ?? DEFAULT_PREPARE_CAP_USD;
    const inputs = new Map(
      pending.map((chunk) => [formattedInput(config.project, chunk, model), chunk]),
    );
    const sourceOf = (input: string) => inputs.get(input)!.source;
    // Preflight. Nothing below spends until every input is classified (index,
    // cache or paid), token-counted against the model limit and priced.
    const skipped = new Map<string, SkipReason>();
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
      if (tokens > budget.limit) skipped.set(sourceOf(input), 'input_too_large');
      counts.set(input, tokens);
    }
    const paid = uncached.filter((input) => !skipped.has(sourceOf(input)));
    const tokens = paid.reduce((sum, input) => sum + counts.get(input)!, 0);
    const estimatedUsd = usd(tokens * embeddingTokenPrice(model));
    for (const source of skipped.keys())
      progress(`Skipping ${source}: a passage exceeds the embedding model input limit.`);
    progress(
      `Scanned ${sources.documents} documents (${sources.unchanged} unchanged, not read again): ${sources.chunks.length} chunks and ${sources.items.length} list items, ${reused.size} reused from the index, ${fromCache.size} from the cache, ${paid.length} to embed (${tokens} tokens, estimated $${estimatedUsd.toFixed(6)}, cap $${capUsd}).`,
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
      const chunk = inputs.get(input)!;
      if (skipped.has(chunk.source)) continue;
      dimensions ??= vector.length;
      const valid = validVector(vector, dimensions);
      const receipt = saveVector(root, profileFor(model, dimensions), chunk.chunkHash, valid);
      receipts.set(chunk.chunkHash, receipt);
      packing.set(receipt.vector, Float32Array.from(valid));
      cachedVectors++;
    }
    meter.stats.embedding.cached += cachedVectors;
    // A batch the provider rejects as invalid input is split until the rejected
    // input is isolated; its document is skipped and reported, the rest proceed.
    // That needs proof the provider accepts other inputs in this run: while it
    // has accepted none, a third rejected input, or rejection of everything,
    // is a provider failure, and the previous snapshot stays published.
    let acceptedInputs = 0;
    const rejectedSources = new Set<string>();
    let rejectedInputs = 0;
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
          rejectedSources.add(sourceOf(batch[0]!));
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
      const batch = inputBatch.filter((input) => !skipped.has(sourceOf(input)));
      if (!batch.length) continue;
      const values = await embedIsolated(batch);
      const expected = model === DEFAULT_MODEL ? 4096 : (dimensions ?? undefined);
      const accepted: [string, number[]][] = [];
      batch.forEach((input, index) => {
        const value = values[index];
        if (!value) {
          skipped.set(sourceOf(input), 'provider_rejected');
          progress(`Skipping ${sourceOf(input)}: the provider rejected one of its passages.`);
        } else accepted.push([input, validVector(value, expected)]);
      });
      if (!accepted.length) continue;
      dimensions ??= accepted[0]![1].length;
      for (const [, value] of accepted) validVector(value, dimensions);
      const profile = profileFor(model, dimensions);
      for (const [input, value] of accepted) {
        const chunk = inputs.get(input)!;
        const receipt = saveVector(root, profile, chunk.chunkHash, value);
        receipts.set(chunk.chunkHash, receipt);
        packing.set(receipt.vector, Float32Array.from(value));
      }
      embeddedVectors += accepted.length;
      progress(`Embedded ${embeddedVectors} of ${paid.length} passages.`);
    }
    if (providerFailure()) throw blocked();
    const kept = (source: string) => !skipped.has(source);
    const chunks = sources.chunks.filter((chunk) => kept(chunk.source));
    const items = sources.items.filter((item) => kept(item.source));
    const documents = sources.sources.filter((source) => kept(source.source));
    const stored = <T extends { chunkHash: string }>(unit: T) => {
      const receipt = receipts.get(unit.chunkHash)!;
      return { ...unit, vector: receipt.vector, vectorHash: receipt.vectorHash };
    };
    const snapshot: Snapshot = {
      schemaVersion: SCHEMA_VERSION,
      project: config.project,
      preparedAt: new Date().toISOString(),
      profile: profileFor(model, dimensions),
      documents: documents.length,
      sources: documents,
      lexical: timed('lexical', () => buildLexical(chunks)),
      itemLexical: timed('item lexical', () => buildLexical(items.map(itemLexicalView))),
      chunks: chunks.map(stored),
      items: items.map(stored),
      scanner: SCANNER,
    };
    const current = timed('publish', () => publish(root, snapshot, config, packing));
    // Vectors the new snapshot dropped stay reusable, staged, until gc.
    const inPack = new Set(packOrder(current));
    const orphans: { receipt: Receipt; values: Float32Array }[] = [];
    for (const unit of old ? [...old.chunks, ...old.items] : []) {
      const values = packed.get(unit.vector);
      if (inPack.has(unit.vector) || !values) continue;
      inPack.add(unit.vector);
      orphans.push({ receipt: { ...unit, profile: old!.profile }, values });
    }
    timed('settle', () => settle(root, current, orphans));
    const spent = costSince(meter, mark);
    return {
      project: config.project,
      preparedAt: snapshot.preparedAt,
      documents: snapshot.documents,
      chunks: snapshot.chunks.length,
      items: snapshot.items.length,
      rebuilt,
      reusedVectors: reused.size,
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
