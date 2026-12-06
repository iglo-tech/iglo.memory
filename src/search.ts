import { AppError, describeError, type Stage } from '@/src/errors';
import {
  DEFAULT_MODEL,
  DEFAULT_RERANK_MODEL,
  EXPANSION_ENABLED,
  JUDGE_MODEL,
  judgeModel,
  rerankModel,
  sourcesOf,
  type Config,
} from '@/src/config';
import { compareUtf8, formattedInput, scanSources, sourceWalk } from '@/src/chunks';
import { rerank } from '@/src/rerank';
import { excerpt } from '@/src/presentation';
import { embed, validVector } from '@/src/embedding';
import { expand, summarizeExpansion, type Expansion } from '@/src/expansion';
import { budgetFor } from '@/src/token-budget';
import { scoreLexical } from '@/src/lexical';
import { credentialStatus, nameRejectedKey, requireCredential } from '@/src/credentials';
import { withIndexLock } from '@/src/lock';
import { questionKind, type QuestionKind } from '@/src/question';
import {
  checkedNorm,
  metadataFields,
  RESPONSE_VERSION,
  type Index,
  type StoredChunk,
  type StoredItem,
} from '@/src/store';
import { buildIndex, mayHoldVectors, type Built } from '@/src/build-index';
import { activeProfile, checkRoots, collect, LAYOUT, vectorKey } from '@/src/vectors';
import { costSince, PaidCache, usd } from '@/src/paid-cache';
import { autoEmbedCap, embeddingTokenPrice } from '@/src/pricing';
import { begin, timed, timedAsync } from '@/src/timings';
import { judge, JUDGE_PASSAGE_CHARACTERS, JUDGE_PASSAGES, type JudgePassage } from '@/src/judge';
import { MAX_RESULTS, type SearchOptions } from '@/src/arguments';

function norm(values: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i]! * values[i]!;
  return Math.sqrt(sum);
}
type Unit = StoredChunk | StoredItem;
function comparePassages(a: Unit, b: Unit) {
  return (
    compareUtf8(a.source, b.source) ||
    a.start - b.start ||
    a.end - b.end ||
    compareUtf8(a.passageId, b.passageId)
  );
}
type Candidate<T extends Unit = StoredChunk> = { chunk: T; score: number };
/**
 * Whether a source is in a search's scope (`search --path`): it is one of the
 * normalized prefixes (src/arguments.ts, `normalizePathPrefix`) or lies under
 * one. `undefined`, the default, is every source. A scope filters each
 * candidate list before it is cut to its top 40, so a scoped search fills its
 * lists from the files in scope, not from what is left of the unscoped lists.
 */
export type Scope = ((source: string) => boolean) | undefined;
export function scopeOf(paths: readonly string[] | undefined): Scope {
  if (!paths?.length) return undefined;
  return (source) => paths.some((path) => source === path || source.startsWith(path + '/'));
}
function vectorCandidates<T extends Unit>(
  units: readonly T[],
  vectors: ReadonlyMap<string, ArrayLike<number>>,
  queryVector: number[],
  vectorNorms?: ReadonlyMap<string, number>,
  scope?: Scope,
): Candidate<T>[] {
  // A typed copy holds the same doubles and gives the JIT a monomorphic loop. One
  // accumulator in index order keeps every score bit-identical.
  const query = Float64Array.from(queryVector);
  const queryNorm = norm(query);
  // A unit without a vector (not embedded yet) is in the BM25 lists only.
  return units
    .filter((unit) => vectors.has(unit.vector) && (!scope || scope(unit.source)))
    .map((chunk) => {
      const values = vectors.get(chunk.vector)!;
      const length = values.length;
      let dot = 0;
      for (let i = 0; i < length; i++) dot += values[i]! * query[i]!;
      return { chunk, score: dot / ((vectorNorms?.get(chunk.vector) ?? norm(values)) * queryNorm) };
    })
    .sort((a, b) => b.score - a.score || comparePassages(a.chunk, b.chunk))
    .slice(0, 40);
}
function lexicalCandidates<T extends Unit>(
  index: Index['lexical'],
  byId: ReadonlyMap<string, T>,
  query: string,
  scope?: Scope,
): Candidate<T>[] {
  // BM25 statistics stay those of the whole index: a scope only drops passages.
  const scored = scoreLexical(index, query).map((item) => ({
    chunk: byId.get(item.passageId)!,
    score: item.score,
  }));
  return (scope ? scored.filter(({ chunk }) => scope(chunk.source)) : scored)
    .sort((a, b) => b.score - a.score || comparePassages(a.chunk, b.chunk))
    .slice(0, 40);
}
export function originalCandidates(
  snapshot: Index,
  vectors: ReadonlyMap<string, ArrayLike<number>>,
  query: string,
  queryVector: number[],
  vectorNorms?: ReadonlyMap<string, number>,
) {
  const byId = new Map(snapshot.chunks.map((chunk) => [chunk.passageId, chunk]));
  return {
    vector: vectorCandidates(snapshot.chunks, vectors, queryVector, vectorNorms),
    lexical: lexicalCandidates(snapshot.lexical, byId, query),
  };
}
/** The item lists of the original question: vector and BM25, top 40 each. */
export function itemCandidates(
  snapshot: Index,
  vectors: ReadonlyMap<string, ArrayLike<number>>,
  query: string,
  queryVector: number[],
  vectorNorms?: ReadonlyMap<string, number>,
  scope?: Scope,
) {
  const byId = new Map(snapshot.items.map((item) => [item.passageId, item]));
  return {
    vector: vectorCandidates(snapshot.items, vectors, queryVector, vectorNorms, scope),
    lexical: lexicalCandidates(snapshot.itemLexical, byId, query, scope),
  };
}
/** Items ranked by reciprocal-rank fusion of their two lists, as passages are. */
export function fuseItems(lists: {
  vector: Candidate<StoredItem>[];
  lexical: Candidate<StoredItem>[];
}): Candidate<StoredItem>[] {
  const scores = new Map<string, Candidate<StoredItem>>();
  for (const list of [lists.vector, lists.lexical])
    list.slice(0, 40).forEach(({ chunk }, index) => {
      const current = scores.get(chunk.passageId) ?? { chunk, score: 0 };
      current.score += 2 / (61 + index);
      scores.set(chunk.passageId, current);
    });
  return [...scores.values()].sort(
    (a, b) => b.score - a.score || comparePassages(a.chunk, b.chunk),
  );
}
/**
 * The reranked pool: `RERANK_POOL.passages` fused passages, then the best fused
 * items up to `RERANK_POOL.total` documents (the reranker takes at most 40),
 * then more passages if slots are left. The passages fusion guarantees (the top
 * 8 of each original list, see `guaranteedPassages`) are kept first: a passage
 * found by one list only, such as an exact identifier BM25 ranks first, fuses
 * below every passage both lists found. Passages keep their fused order. A
 * search reranks about as many tokens as before items existed (items are
 * short), and exactly the same passages when a corpus has no items.
 */
export const RERANK_POOL = { passages: 32, total: 40 };
export function rerankPool(
  passages: Candidate[],
  items: Candidate<StoredItem>[],
  guaranteed: ReadonlySet<string> = new Set(),
  pool = RERANK_POOL,
): Candidate<Unit>[] {
  const taken = Math.min(
    items.length,
    Math.max(0, pool.total - Math.min(passages.length, pool.passages)),
  );
  const room = Math.max(0, pool.total - taken);
  const kept = new Set(
    passages.filter(({ chunk }) => guaranteed.has(chunk.passageId)).slice(0, room),
  );
  for (const candidate of passages) {
    if (kept.size >= room) break;
    kept.add(candidate);
  }
  return [...passages.filter((candidate) => kept.has(candidate)), ...items.slice(0, taken)];
}
/** The first `count` distinct passages of each original list, which fusion keeps. */
export function guaranteedPassages(
  lists: { vector: Candidate[]; lexical: Candidate[] },
  count = 8,
): Set<string> {
  const ids = new Set<string>();
  for (const list of [lists.vector, lists.lexical]) {
    const seen = new Set<string>();
    for (const { chunk } of list) {
      if (seen.size >= count) break;
      seen.add(fusionKey(chunk));
      ids.add(chunk.passageId);
    }
  }
  return ids;
}
const fusionKey = (chunk: StoredChunk) => JSON.stringify([chunk.source, chunk.start, chunk.end]);
export function fuseCandidates(
  lists: { vector: Candidate[]; lexical: Candidate[] },
  expanded: Candidate[][] = [],
): Candidate[] {
  const scores = new Map<string, Candidate>();
  const protectedIds = new Set<string>();
  const key = fusionKey;
  const channels = [
    { candidates: lists.vector, original: true },
    { candidates: lists.lexical, original: true },
    ...expanded.map((candidates) => ({ candidates, original: false })),
  ];
  for (const { candidates: list, original } of channels) {
    const seen = new Set<string>();
    let rank = 0;
    for (const { chunk } of list) {
      const id = key(chunk);
      if (seen.has(id)) continue;
      seen.add(id);
      rank++;
      if (rank > 40) break;
      if (original && rank <= 8) protectedIds.add(id);
      const current = scores.get(id) ?? { chunk, score: 0 };
      current.score += (original ? 2 : 1) / (60 + rank);
      scores.set(id, current);
    }
  }
  const ordered = [...scores.values()].sort(
    (a, b) => b.score - a.score || comparePassages(a.chunk, b.chunk),
  );
  const selected = new Set(protectedIds);
  const perFile = new Map<string, number>();
  const add = (item: Candidate) => {
    selected.add(key(item.chunk));
    perFile.set(item.chunk.source, (perFile.get(item.chunk.source) ?? 0) + 1);
  };
  for (const item of ordered) if (protectedIds.has(key(item.chunk))) add(item);
  const deferred: Candidate[] = [];
  for (const item of ordered) {
    if (selected.has(key(item.chunk))) continue;
    if (selected.size >= 40) break;
    if ((perFile.get(item.chunk.source) ?? 0) < 2) add(item);
    else deferred.push(item);
  }
  for (const item of deferred) {
    if (selected.size >= 40) break;
    add(item);
  }
  return ordered.filter((item) => selected.has(key(item.chunk)));
}
/**
 * One entry per passage, in rerank order: an item and its passage are one
 * family, scored by its best-scored member. The passage is what is returned;
 * when an item scored best, it is the `focus` the excerpt must show.
 */
export function families(
  scores: { index: number; score: number }[],
  candidates: Candidate<Unit>[],
  byId: ReadonlyMap<string, StoredChunk>,
) {
  const seen = new Set<string>();
  const result: { chunk: StoredChunk; focus?: StoredItem; score: number }[] = [];
  for (const { index, score } of scores) {
    const unit = candidates[index]!.chunk;
    const parent = 'parent' in unit ? unit.parent : unit.passageId;
    if (seen.has(parent)) continue;
    seen.add(parent);
    const chunk = byId.get(parent)!;
    result.push('parent' in unit ? { chunk, focus: unit, score } : { chunk, score });
  }
  return result;
}
// Development-selected; see docs/decisions.md ("Abstain when the notes do not
// answer", its recall-first recalibration and "Open questions: relax the lift
// rule" and "Permission and how-to questions"). Calibrated only for the default Qwen embedding profile and Voyage
// rerank-2.5: neither score is a probability.
export const MINIMUM_SCORE = 0.435546875;
export type Abstention = {
  minimumLift: number;
  /** Replaces `minimumLift` for open questions (see src/question.ts). */
  openLift: number;
  /**
   * An open or permission question whose best rerank score is at least this
   * keeps its results whatever the lift. Absent: open questions need
   * `openLift` and permission questions `minimumLift`.
   */
  topicScore?: number;
  strongLift: number;
  confidentScore: number;
};
export const ABSTENTION: Abstention = {
  minimumLift: 0.025,
  openLift: -0.0875,
  topicScore: 0.61,
  strongLift: 0.07,
  confidentScore: 0.85,
};
/**
 * Near-miss questions find passages on the right topic (high cosine) that the
 * reranker does not judge to answer them (little lift above that cosine).
 * Abstain unless the best rerank score is confident on its own, or rises at
 * least `minimumLift` above the best cosine of the original question. An open
 * question (how does X look, how do I, why) is answered by a passage on its
 * topic, so it only needs `openLift`, which may be below zero. When the
 * reranker rates that passage at least `topicScore`, an open question or a
 * permission question (can I, czy wolno mi), which the rule on its topic
 * answers, needs no lift at all: its cosine to the passage can be as high as
 * the rerank score, or higher.
 */
export function abstains(
  topRerank: number,
  topCosine: number,
  rule: Abstention | null,
  kind: QuestionKind = 'specific',
) {
  if (rule === null || topRerank >= rule.confidentScore) return false;
  if (kind !== 'specific' && rule.topicScore !== undefined && topRerank >= rule.topicScore)
    return false;
  return topRerank - topCosine < (kind === 'open' ? rule.openLift : rule.minimumLift);
}
/**
 * `low` marks results kept only by the recall-first margin: a lift between
 * `minimumLift` and `strongLift`. About a third of those were near misses in
 * calibration, so the reader should check them. `unrated`: no calibrated rule.
 */
export function confidence(topRerank: number, topCosine: number, rule: Abstention | null) {
  if (rule === null) return 'unrated' as const;
  return topRerank >= rule.confidentScore || topRerank - topCosine >= rule.strongLift
    ? ('high' as const)
    : ('low' as const);
}
/**
 * The grey zone below the abstention rule where the answer judge
 * (src/judge.ts) decides: the best passage scores at least `minimumScore` and
 * its lift is at least `minimumLift`. Below it search abstains without asking.
 * Fitted on the evaluation sets (docs/decisions.md, "Ask a model when search
 * would abstain"); on the scale of the default reranker.
 */
export type JudgeZone = { minimumScore: number; minimumLift: number };
export const JUDGE_ZONE: JudgeZone = { minimumScore: MINIMUM_SCORE, minimumLift: -0.15 };
/** Whether a search that abstains under `rule` asks the judge. */
export function judged(
  topRerank: number,
  topCosine: number,
  rule: Abstention | null,
  kind: QuestionKind = 'specific',
  zone: JudgeZone = JUDGE_ZONE,
) {
  return (
    abstains(topRerank, topCosine, rule, kind) &&
    topRerank >= zone.minimumScore &&
    topRerank - topCosine >= zone.minimumLift
  );
}
/**
 * What the judge reads: the best `JUDGE_PASSAGES` passages in rerank order,
 * whatever their score, each with its file, heading path and text. The answer
 * is not always in a passage above the score cutoff (docs/decisions.md, "Judge
 * the five best passages"). A passage longer than `JUDGE_PASSAGE_CHARACTERS`
 * is sent as the window of that length centred on its excerpt, which shows the
 * best-scored item when there is one.
 */
export function judgePassages(
  snapshot: Index,
  ranked: { chunk: StoredChunk; focus?: StoredItem; score: number }[],
  query: string,
): JudgePassage[] {
  return ranked.slice(0, JUDGE_PASSAGES).map(({ chunk, focus }) => {
    const characters = Array.from(chunk.text);
    let text = chunk.text;
    if (characters.length > JUDGE_PASSAGE_CHARACTERS) {
      const { snippetSpan } = excerpt(snapshot, chunk, query, focus);
      const centre = Math.floor((snippetSpan.start + snippetSpan.end) / 2) - chunk.start;
      const start = Math.max(
        0,
        Math.min(
          characters.length - JUDGE_PASSAGE_CHARACTERS,
          centre - JUDGE_PASSAGE_CHARACTERS / 2,
        ),
      );
      text = characters.slice(start, start + JUDGE_PASSAGE_CHARACTERS).join('');
    }
    return { source: chunk.source, section: chunk.headings.join(' > '), text };
  });
}
/**
 * The response's `judge`. `not_run`: search kept its results, or the best
 * passage was below the grey zone. `answered`: the judge quoted a passage that
 * answers, and the results are returned, with every quoted passage even when
 * it scores below the cutoff. `not_answered`: search abstained.
 * `failed`: the call failed or ran out of time, and search abstained as it
 * would without the judge.
 */
export type JudgeOutcome =
  | { status: 'not_run' | 'answered' | 'not_answered' }
  | { status: 'failed'; reason: string; code: string };
/**
 * A stage that failed without failing the search (docs/decisions.md, "Clear,
 * actionable failures"): the error as a failed command reports it, plus its
 * `effect`. `unreranked`: the rerank failed, so the results are the fused
 * candidates in fusion order, unchecked by the reranker, with confidence
 * `unrated`. `abstained`: the answer judge failed, so search abstained as it
 * would without it.
 */
export type Degradation = ReturnType<typeof describeError> & {
  stage: Stage;
  effect: 'unreranked' | 'abstained';
};
function degradation(stage: Stage, effect: Degradation['effect'], error: unknown): Degradation {
  return { ...describeError(error), stage, effect };
}
/** Time kept after a failed rerank to return the unreranked results. */
export const RERANK_RESERVE_MS = 500;
/** Longest wait for the judge, and the time kept for the rest of the search. */
export const JUDGE_TIMEOUT_MS = 3000;
const JUDGE_RESERVE_MS = 500;
/** Why the judge failed: `timeout`, a transport reason, or an error code. */
function judgeFailure(error: unknown): string {
  if (!(error instanceof AppError)) return 'internal';
  if (error.code === 'SEARCH_TIMEOUT') return 'timeout';
  return error.details?.reason ?? error.code;
}
/** The judge's own time limit running out is a provider timeout, not the search's. */
function judgeError(error: unknown): unknown {
  return error instanceof AppError && error.code === 'SEARCH_TIMEOUT'
    ? new AppError('PROVIDER_TIMEOUT', { stage: 'judge', reason: 'timeout' })
    : error;
}
function judgeCode(error: unknown): string {
  return describeError(judgeError(error)).code;
}
/**
 * Names the retrieval pipeline in every response. v8: judge-quoted passages
 * first (docs/decisions.md, "Judge-quoted passages first"); v7: the judge reads the five
 * best passages with prompt v3, and a quoted passage is returned below the
 * cutoff (docs/decisions.md, "Judge the five best passages"); v6: the answer judge in the
 * grey zone below abstention (docs/decisions.md, "Ask a model when search
 * would abstain"); v5: list items and table
 * rows are reranked next to their passages (docs/decisions.md, "Index list
 * items and table rows"); v4: the Polish-aware lexical
 * leg (docs/decisions.md, "Polish-aware lexical search"); v3: query expansion
 * off; v2 expanded every question.
 */
export const RETRIEVAL_REVISION = 'qwen-voyage-v8';
/** The response's `expansion` when the stage is off: nothing was generated. */
const EXPANSION_OFF = { status: 'off', variants: 0, dropped: 0 } as const;
export function checkSearchDeadline(deadline: number) {
  if (performance.now() >= deadline) throw new AppError('SEARCH_TIMEOUT');
}
/** The longest a search spends embedding units the committed store lacks. */
export const AUTO_EMBED_MS = 10_000;
/** Time kept after that for the question, rerank and judge. */
const AUTO_EMBED_RESERVE_MS = 8_000;
/** Auto-embed failures that fail the search: a retry or `prepare` would fail the same way. */
const FATAL_AUTO_EMBED = new Set(['API_KEY_REJECTED', 'CREDITS_EXHAUSTED', 'MODEL_UNAVAILABLE']);
/**
 * Fills `built.vectors` for units the committed store lacks (`built.pending`):
 * first from the paid-call cache, then, when the token estimate of the rest is
 * within `capUsd`, from the provider, into the cache only. The repository is
 * never written. Returns how many keys it filled. A rejected key, exhausted
 * credits or an unavailable model fail the search; any other failure, or the
 * time limit, leaves the units unembedded.
 */
async function fillVectors(
  built: Built,
  config: Config,
  meter: PaidCache,
  embedding: typeof embed,
  key: string,
  request: typeof fetch,
  capUsd: number,
  transport: { deadline: number; signal: AbortSignal },
): Promise<number> {
  if (!built.pending.size) return 0;
  const model = config.embedding.model;
  const budget = budgetFor(model);
  const inputs = new Map<string, string[]>();
  for (const [vectorKey, unit] of built.pending) {
    const input = formattedInput(config.project, unit, model);
    inputs.set(input, [...(inputs.get(input) ?? []), vectorKey]);
  }
  let filled = 0;
  const add = (input: string, vector: number[]) => {
    const values = Float32Array.from(validVector(vector, built.dimensions ?? undefined));
    built.dimensions ??= values.length;
    for (const vectorKey of inputs.get(input)!) {
      built.vectors.set(vectorKey, values);
      built.norms.set(vectorKey, checkedNorm(values));
      built.pending.delete(vectorKey);
      filled++;
    }
    inputs.delete(input);
  };
  let cached = 0;
  for (const input of inputs.keys()) {
    const vector = meter.readVector(model, null, input, built.dimensions ?? undefined);
    if (!vector) continue;
    add(input, vector);
    cached++;
  }
  meter.stats.embedding.cached += cached;
  if (!inputs.size || capUsd <= 0) return filled;
  // Inputs over the model's limit are left for prepare, which marks them skipped.
  const paid: string[] = [];
  let tokens = 0;
  for (const input of inputs.keys()) {
    const count = budget.count(input);
    if (count > budget.limit) continue;
    tokens += count;
    paid.push(input);
  }
  if (!paid.length || usd(tokens * embeddingTokenPrice(model)) > capUsd) return filled;
  const deadline = Math.min(
    performance.now() + AUTO_EMBED_MS,
    transport.deadline - AUTO_EMBED_RESERVE_MS,
  );
  if (deadline <= performance.now()) return filled;
  const batches = budget.batches(paid);
  const results = await timedAsync('auto embedding', () =>
    Promise.allSettled(
      batches.map((batch) =>
        // No backup request: it would bill a whole batch twice.
        embedding(batch, model, key, undefined, request, undefined, {
          deadline,
          signal: transport.signal,
          hedgeAfter: Infinity,
        }),
      ),
    ),
  );
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      const error = result.reason;
      if (error instanceof AppError && FATAL_AUTO_EMBED.has(error.code)) throw error;
      return;
    }
    const batch = batches[index]!;
    if (result.value.length !== batch.length) return;
    batch.forEach((input, position) => {
      try {
        add(input, result.value[position]!);
      } catch {
        /* An invalid vector leaves its unit unembedded. */
      }
    });
  });
  return filled;
}
export async function search(
  root: string,
  config: Config,
  query: string,
  embedding = embed,
  credential = requireCredential,
  options: {
    deadline?: number;
    /**
     * The expansion stage; `null` turns it off. Default: `expand` when
     * EXPANSION_ENABLED, else off. A stub may omit `dropped` (counts as zero).
     */
    expansion?:
      | ((...args: Parameters<typeof expand>) => Promise<Expansion & { dropped?: number }>)
      | null;
    reranking?: typeof rerank;
    minimumScore?: number;
    /** `null` turns abstention off; the default depends on the embedding model. */
    abstention?: Abstention | null;
    /** The answer judge; `null` turns it off (search then abstains as before). */
    judging?: typeof judge | null;
    /** Paid-call cache and meter. Without one, calls are metered but not cached. */
    cache?: PaidCache;
    /** Provider transport under the cache; tests replace it. */
    fetch?: typeof fetch;
    /**
     * Fail the search when the rerank fails, instead of returning unreranked
     * results. Evaluation runs set it: a degraded result is not a measurement.
     */
    strict?: boolean;
    /** Where the key came from, named in a degraded API_KEY_REJECTED; tests replace it. */
    keySource?: () => ReturnType<typeof credentialStatus>['source'];
    /** Most the units the store lacks may cost to embed; default `autoEmbedCap(config)`. */
    autoEmbedCapUsd?: number;
    /** The derived index cache folder (src/index-cache.ts); none by default. */
    indexCache?: string | null;
  } & SearchOptions = {},
) {
  const deadline = options.deadline ?? performance.now() + 30_000;
  const meter = options.cache ?? new PaidCache(null);
  const request = meter.fetch(options.fetch ?? fetch);
  const mark = meter.mark();
  const cost = () => costSince(meter, mark);
  try {
    checkSearchDeadline(deadline);
    const budget = budgetFor(config.embedding.model);
    const capUsd = options.autoEmbedCapUsd ?? autoEmbedCap(config);
    // The query embedding starts before the index is built, so the local work
    // runs while the provider answers (docs/decisions.md, "Overlap index
    // loading with the query embedding"). A problem with the query or the
    // credential only keeps it from starting: errors are still reported in the
    // old order, index first, and an index that turns out empty or invalid
    // aborts it.
    let input: string | undefined, key: string | undefined;
    let early: { error: unknown } | undefined;
    try {
      input = budget.formatQuery(query);
      budget.batches([input]);
      key = timed('credential', credential);
    } catch (error) {
      early = { error };
    }
    const controller = new AbortController();
    const transport = { deadline, signal: controller.signal };
    let firstFailure: { error: unknown } | undefined;
    const observe = async <T>(operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        firstFailure ??= { error };
        controller.abort();
        throw error;
      }
    };
    // The vector length is checked once the index is built. The request body
    // never carries it.
    const embedQuery = () =>
      observe(() =>
        timedAsync('embedding', () =>
          embedding(
            [input!],
            config.embedding.model,
            key!,
            undefined,
            request,
            undefined,
            transport,
          ),
        ),
      );
    // Sent early only when the store may hold vectors of this model.
    const original =
      early || !mayHoldVectors(root, config.embedding.model) ? undefined : embedQuery();
    original?.catch(() => {});
    // No lock: search only reads, and every file prepare and gc write appears
    // whole (temporary file, then rename) or vanishes, which reads as absent
    // (docs/decisions.md, "Search and status read without the lock").
    let built: Built;
    try {
      checkSearchDeadline(deadline);
      built = timed('index', () =>
        buildIndex(root, config, { cacheDirectory: options.indexCache }),
      );
      checkSearchDeadline(deadline);
    } catch (error) {
      controller.abort();
      throw error;
    }
    const corpus = built.index;
    const { vectors, norms } = built;
    const stats = built.stats;
    // `stale`: the committed store lacks vectors of these notes; run prepare.
    const stale = () => stats.unembedded > 0 || stats.autoEmbedded > 0;
    if (!corpus.chunks.length) {
      // An empty index with a request out (the store held vectors of deleted
      // notes): it is aborted and settled first, so that `cost` counts it.
      controller.abort();
      await original?.catch(() => {});
      return {
        query,
        responseVersion: RESPONSE_VERSION,
        scoreKind: 'ordinal',
        retrievalRevision: RETRIEVAL_REVISION,
        index: stats,
        stale: stale(),
        found: false,
        reason: 'empty_index',
        cost: cost(),
        results: [],
      };
    }
    // A prefix that holds no indexed file is an error, not an empty answer,
    // even beside prefixes that match: a mistyped prefix must not read as
    // "the notes do not say" about the folder it meant.
    const scope = scopeOf(options.paths);
    const paths = scope ? options.paths : undefined;
    const unmatched = (paths ?? []).filter((path) => {
      const one = scopeOf([path])!;
      return !corpus.chunks.some(({ source }) => one(source));
    });
    if (unmatched.length) {
      controller.abort();
      await original?.catch(() => {});
      throw new AppError('PATH_NOT_FOUND', { paths: unmatched });
    }
    if (early) throw early.error;
    checkSearchDeadline(deadline);
    const limit = options.limit ?? MAX_RESULTS;
    const filling = observe(() =>
      fillVectors(built, config, meter, embedding, key!, request, capUsd, transport),
    );
    // With no vector at all, committed or filled, there is nothing to compare
    // the question with: search is lexical only, and its embedding is never
    // requested (or paid for).
    const queryEmbedding = observe(async (): Promise<number[]> => {
      if (!original && !vectors.size) {
        await filling;
        if (!vectors.size) return [];
      }
      return (await (original ?? embedQuery()))[0]!;
    });
    const stage =
      options.expansion !== undefined ? options.expansion : EXPANSION_ENABLED ? expand : null;
    const generated = observe(async () => {
      if (!stage) return { expansion: null, generatedVectors: [] };
      const expansion = await stage(query, key!, transport, request);
      checkSearchDeadline(deadline);
      const inputs = [
        ...expansion.vec.map((variant) => budget.formatQuery(variant)),
        ...expansion.hyde,
      ];
      const generatedVectors: number[][] = [];
      for (const batch of budget.batches(inputs)) {
        checkSearchDeadline(deadline);
        if (controller.signal.aborted)
          throw new AppError('EMBEDDING_FAILED', {
            stage: 'embedding',
            reason: 'transport',
          });
        generatedVectors.push(
          ...(await embedding(
            batch,
            config.embedding.model,
            key!,
            built.dimensions ?? undefined,
            request,
            undefined,
            transport,
          )),
        );
      }
      return { expansion, generatedVectors };
    });
    await Promise.allSettled([queryEmbedding, generated, filling]);
    checkSearchDeadline(deadline);
    if (firstFailure) throw firstFailure.error;
    stats.autoEmbedded = await filling;
    stats.unembedded = built.pending.size;
    const queryVector = await queryEmbedding;
    // Without any vector there is nothing to compare the question's length with.
    if (vectors.size && queryVector.length !== built.dimensions)
      throw new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'invalid_response' });
    const { expansion, generatedVectors } = await generated;
    const byId = new Map(corpus.chunks.map((chunk) => [chunk.passageId, chunk]));
    // Informational only: nothing below ranks, filters or hides on it.
    const metadata = metadataFields(corpus);
    const lists = {
      vector: timed('vector candidates', () =>
        vectorCandidates(corpus.chunks, vectors, queryVector, norms, scope),
      ),
      lexical: timed('lexical candidates', () =>
        lexicalCandidates(corpus.lexical, byId, query, scope),
      ),
    };
    const expanded: Candidate[][] = [];
    for (const variant of expansion?.lex ?? []) {
      checkSearchDeadline(deadline);
      expanded.push(lexicalCandidates(corpus.lexical, byId, variant, scope));
    }
    for (const vector of generatedVectors) {
      checkSearchDeadline(deadline);
      expanded.push(vectorCandidates(corpus.chunks, vectors, vector, norms, scope));
    }
    const items = timed('item candidates', () =>
      fuseItems(itemCandidates(corpus, vectors, query, queryVector, norms, scope)),
    );
    const fused = timed('fusion', () => fuseCandidates(lists, expanded));
    const candidates = rerankPool(fused, items, guaranteedPassages(lists));
    checkSearchDeadline(deadline);
    // Neither list found anything (no vectors, and no term of the question in
    // the notes): nothing to rerank.
    if (!candidates.length)
      return {
        query,
        paths,
        responseVersion: RESPONSE_VERSION,
        scoreKind: 'ordinal',
        retrievalRevision: RETRIEVAL_REVISION,
        index: stats,
        stale: stale(),
        expansion: expansion ? summarizeExpansion(expansion) : EXPANSION_OFF,
        judge: { status: 'not_run' } as JudgeOutcome,
        cost: cost(),
        found: false,
        reason: 'no_relevant_passages',
        degraded: undefined,
        results: [],
      };
    const degraded: Degradation[] = [];
    // A configured model replaces a pinned one (src/config.ts): the cutoffs and
    // the abstention rule are on the pinned reranker's scale, so they are off,
    // and what the replaced model decides is reported `unrated`.
    const reranker = rerankModel(config);
    const customRerank = reranker !== DEFAULT_RERANK_MODEL;
    const customJudge = judgeModel(config) !== JUDGE_MODEL;
    let scores: { index: number; score: number }[];
    try {
      scores = await timedAsync('rerank', () =>
        (options.reranking ?? rerank)(
          query,
          candidates.map(({ chunk }) =>
            formattedInput(config.project, chunk, config.embedding.model),
          ),
          reranker,
          key!,
          {
            deadline: deadline - RERANK_RESERVE_MS,
            // Any listed model ID, checked as an evaluation variant's is.
            ...(customRerank ? { variant: true } : {}),
          },
          request,
        ),
      );
    } catch (error) {
      // A transient rerank failure degrades the search: the fused candidates
      // are returned unreranked and marked. A failure that a retry cannot fix
      // (a rejected key, no credits, a retired model, a refused request) still
      // fails it: degrading would hide it behind unreranked results on every
      // search (docs/decisions.md, "Clear, actionable failures").
      if (options.strict || !(error instanceof AppError)) throw error;
      // The rerank's share of the deadline ran out, before or during the call.
      const failure =
        error.code === 'SEARCH_TIMEOUT'
          ? new AppError('SEARCH_TIMEOUT', { stage: 'rerank', reason: 'deadline' })
          : error;
      if (!describeError(failure).retryable) throw error;
      checkSearchDeadline(deadline);
      degraded.push(degradation('rerank', 'unreranked', failure));
      const endExcerpts = begin('excerpts');
      const results = fused.slice(0, limit).map(({ chunk }, rank) => ({
        score: Math.round((1 / (rank + 1)) * 1e6) / 1e6,
        passageId: chunk.passageId,
        source: chunk.source,
        ...metadata(chunk),
        heading: chunk.heading,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        ...excerpt(corpus, chunk, query),
      }));
      endExcerpts();
      checkSearchDeadline(deadline);
      return {
        query,
        paths,
        responseVersion: RESPONSE_VERSION,
        scoreKind: 'ordinal',
        retrievalRevision: RETRIEVAL_REVISION,
        index: stats,
        stale: stale(),
        expansion: expansion ? summarizeExpansion(expansion) : EXPANSION_OFF,
        judge: { status: 'not_run' } as JudgeOutcome,
        cost: cost(),
        found: results.length > 0,
        confidence: 'unrated' as const,
        degraded,
        results,
      };
    }
    // Development-selected cutoff; scores are not calibrated probabilities.
    // See docs/retrieval-v2-design.md for sensitivity and rollout limits.
    const minimumScore = options.minimumScore ?? (customRerank ? -Infinity : MINIMUM_SCORE);
    // The rule was calibrated with every passage in the vector list: while some
    // are missing, the top cosine it compares with is not the real one.
    const abstention =
      stats.unembedded > 0
        ? null
        : options.abstention !== undefined
          ? options.abstention
          : config.embedding.model === DEFAULT_MODEL && !customRerank
            ? ABSTENTION
            : null;
    // Abstention reads passage scores only. An item scored alone rises above its
    // passage for near misses as often as for answers, so item scores rank and
    // place excerpts but do not decide whether to answer (docs/decisions.md,
    // "Index list items and table rows").
    const topRerank =
        scores.find(({ index }) => !('parent' in candidates[index]!.chunk))?.score ?? 0,
      topCosine = lists.vector[0]?.score ?? 0;
    const kind = questionKind(query);
    const abstained = abstains(topRerank, topCosine, abstention, kind);
    const ranked = families(scores, candidates, byId);
    // Search would abstain, but the best passage is close: ask the judge whether
    // one of the best passages answers. Its failure never fails the search.
    let judgement: JudgeOutcome = { status: 'not_run' };
    // Passages the judge quoted: returned even below the score cutoff.
    const quotedPassages = new Set<StoredChunk>();
    const judging = options.judging !== undefined ? options.judging : judge;
    if (judging && judged(topRerank, topCosine, abstention, kind)) {
      try {
        const passages = judgePassages(corpus, ranked, query);
        const { answering } = passages.length
          ? await timedAsync('judge', () =>
              judging(
                query,
                passages,
                key!,
                {
                  deadline: Math.min(
                    deadline - JUDGE_RESERVE_MS,
                    performance.now() + JUDGE_TIMEOUT_MS,
                  ),
                },
                request,
                judgeModel(config),
              ),
            )
          : { answering: [] };
        for (const index of answering) quotedPassages.add(ranked[index]!.chunk);
        judgement = { status: answering.length ? 'answered' : 'not_answered' };
      } catch (error) {
        judgement = { status: 'failed', reason: judgeFailure(error), code: judgeCode(error) };
        degraded.push(
          degradation('judge', 'abstained', nameRejectedKey(judgeError(error), options.keySource)),
        );
      }
    }
    const kept = !abstained || judgement.status === 'answered';
    const endExcerpts = begin('excerpts');
    const returned = (kept ? ranked : []).filter(
      ({ chunk, score }) => score >= minimumScore || quotedPassages.has(chunk),
    );
    // Passages the judge quoted come first, in rerank order, so a reader of the
    // top result never meets one the judge said does not answer.
    const results = [
      ...returned.filter(({ chunk }) => quotedPassages.has(chunk)),
      ...returned.filter(({ chunk }) => !quotedPassages.has(chunk)),
    ]
      .slice(0, limit)
      .map(({ chunk, focus }, rank) => ({
        score: Math.round((1 / (rank + 1)) * 1e6) / 1e6,
        passageId: chunk.passageId,
        source: chunk.source,
        ...metadata(chunk),
        heading: chunk.heading,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        ...excerpt(corpus, chunk, query, focus),
      }));
    endExcerpts();
    checkSearchDeadline(deadline);
    // Plain literals keep one normalized union type for callers (no spreads).
    if (!results.length)
      return {
        query,
        paths,
        responseVersion: RESPONSE_VERSION,
        scoreKind: 'ordinal',
        retrievalRevision: RETRIEVAL_REVISION,
        index: stats,
        stale: stale(),
        expansion: expansion ? summarizeExpansion(expansion) : EXPANSION_OFF,
        judge: judgement,
        cost: cost(),
        found: false,
        reason: 'no_relevant_passages',
        degraded: degraded.length ? degraded : undefined,
        results,
      };
    return {
      query,
      paths,
      responseVersion: RESPONSE_VERSION,
      scoreKind: 'ordinal',
      retrievalRevision: RETRIEVAL_REVISION,
      index: stats,
      stale: stale(),
      expansion: expansion ? summarizeExpansion(expansion) : EXPANSION_OFF,
      judge: judgement,
      cost: cost(),
      found: true,
      // A judged answer is below the rule: the reader should check it. A
      // replaced judge was never calibrated: its answer is unrated.
      confidence: abstained
        ? customJudge
          ? ('unrated' as const)
          : ('low' as const)
        : confidence(topRerank, topCosine, abstention),
      degraded: degraded.length ? degraded : undefined,
      results,
    };
  } catch (error) {
    checkSearchDeadline(deadline);
    throw error;
  }
}
/**
 * The index as `search` would build it now, without a provider call: how
 * many units have a committed vector, which do not (`stale`: run prepare and
 * commit `.agent/memory-vectors`), and which documents are skipped.
 */
export async function status(
  root: string,
  config: Config,
  credentials: () => ReturnType<typeof credentialStatus> = credentialStatus,
  /** The derived index cache folder (src/index-cache.ts); none by default. */
  indexCache: string | null = null,
) {
  // No lock, as in search: status only reads.
  const built = buildIndex(root, config, { cacheDirectory: indexCache });
  return {
    responseVersion: RESPONSE_VERSION,
    project: config.project,
    layout: LAYOUT,
    documents: built.index.documents,
    chunks: built.index.chunks.length,
    items: built.index.items.length,
    index: built.stats,
    stale: built.stats.unembedded > 0,
    skippedDocuments: built.skippedDocuments,
    lexicalProfile: built.index.lexical.profile,
    sourceWalk: sourceWalk(root),
    credentials: credentials(),
  };
}
/**
 * Deletes what the active profile's store does not need for the notes as
 * they are now (src/vectors.ts, `collect`); with `allProfiles`, every other
 * profile's folder too. Nothing is deleted while a source root that held
 * notes is missing (SOURCE_MISSING).
 */
export async function gc(root: string, config: Config, allProfiles = false) {
  return withIndexLock(root, () => {
    const model = config.embedding.model;
    const profile = activeProfile(model);
    const scanned = timed('scan', () =>
      scanSources(root, config.project, model, undefined, sourcesOf(config)),
    );
    checkRoots(root, profile, scanned.missing);
    const keys = new Set(
      [...scanned.chunks, ...scanned.items].map((unit) => vectorKey(profile, unit.chunkHash)),
    );
    return {
      responseVersion: RESPONSE_VERSION,
      project: config.project,
      ...collect(root, profile, keys, allProfiles),
    };
  });
}
