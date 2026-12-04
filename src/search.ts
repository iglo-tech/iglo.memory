import { AppError, describeError, type Stage } from '@/src/errors';
import { DEFAULT_MODEL, DEFAULT_RERANK_MODEL, EXPANSION_ENABLED, type Config } from '@/src/config';
import {
  compareUtf8,
  formattedInput,
  sourceHashes,
  sourceWalk,
  type SourceDocument,
} from '@/src/chunks';
import { rerank } from '@/src/rerank';
import { excerpt } from '@/src/presentation';
import { embed } from '@/src/embedding';
import { expand, summarizeExpansion, type Expansion } from '@/src/expansion';
import { budgetFor } from '@/src/token-budget';
import { scoreLexical } from '@/src/lexical';
import type { StoredChunk, StoredItem } from '@/src/store';
import { credentialStatus, nameRejectedKey, requireCredential } from '@/src/credentials';
import { withIndexLock } from '@/src/lock';
import { questionKind, type QuestionKind } from '@/src/question';
import {
  collect,
  loadVectors,
  mayHoldVectors,
  metadataFields,
  readSnapshot,
  type Snapshot,
} from '@/src/store';
import { costSince, PaidCache } from '@/src/paid-cache';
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
  return (scope ? units.filter((unit) => scope(unit.source)) : units)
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
  index: Snapshot['lexical'],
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
  snapshot: Snapshot,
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
  snapshot: Snapshot,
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
  snapshot: Snapshot,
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
    // The query embedding starts before the index loads, so the local work runs
    // while the provider answers (docs/decisions.md, "Overlap index loading with
    // the query embedding"). A problem with the query or the credential only
    // keeps it from starting: errors are still reported in the old order, index
    // first, and an index that turns out empty, missing or invalid aborts it.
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
    // Dimensions come from the snapshot, which is not loaded yet: the vector's
    // length is checked against it below. The request body never carried them.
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
    // Nothing is sent without a snapshot, nor for an empty index (no vectors).
    const original = early || !mayHoldVectors(root) ? undefined : embedQuery();
    original?.catch(() => {});
    let loaded;
    try {
      const endLock = begin('lock');
      loaded = await withIndexLock(
        root,
        () => {
          endLock();
          checkSearchDeadline(deadline);
          const snapshot = timed('snapshot', () => readSnapshot(root, config));
          checkSearchDeadline(deadline);
          const loaded = { snapshot, ...timed('vectors', () => loadVectors(root, snapshot)) };
          checkSearchDeadline(deadline);
          return loaded;
        },
        Math.min(5000, deadline - performance.now()),
      );
      checkSearchDeadline(deadline);
    } catch (error) {
      controller.abort();
      throw error;
    }
    const { snapshot, vectors, norms } = loaded;
    if (!snapshot.chunks.length) {
      // Only a stale pack beside an empty snapshot gets here with a request
      // out. It is aborted and settled first, so that `cost` counts it.
      controller.abort();
      await original?.catch(() => {});
      return {
        query,
        preparedAt: snapshot.preparedAt,
        responseVersion: 2,
        scoreKind: 'ordinal',
        retrievalRevision: RETRIEVAL_REVISION,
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
      return !snapshot.chunks.some(({ source }) => one(source));
    });
    if (unmatched.length) {
      controller.abort();
      await original?.catch(() => {});
      throw new AppError('PATH_NOT_FOUND', { paths: unmatched });
    }
    if (early) throw early.error;
    checkSearchDeadline(deadline);
    const limit = options.limit ?? MAX_RESULTS;
    const dimensions = snapshot.profile.dimensions!;
    const queryEmbedding = observe(async () => {
      const [vector] = await (original ?? embedQuery());
      if (vector!.length !== dimensions)
        throw new AppError('EMBEDDING_FAILED', { stage: 'embedding', reason: 'invalid_response' });
      return vector!;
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
            snapshot.profile.dimensions!,
            request,
            undefined,
            transport,
          )),
        );
      }
      return { expansion, generatedVectors };
    });
    await Promise.allSettled([queryEmbedding, generated]);
    checkSearchDeadline(deadline);
    if (firstFailure) throw firstFailure.error;
    const queryVector = await queryEmbedding;
    const { expansion, generatedVectors } = await generated;
    const byId = new Map(snapshot.chunks.map((chunk) => [chunk.passageId, chunk]));
    // Informational only: nothing below ranks, filters or hides on it.
    const metadata = metadataFields(snapshot);
    const lists = {
      vector: timed('vector candidates', () =>
        vectorCandidates(snapshot.chunks, vectors, queryVector!, norms, scope),
      ),
      lexical: timed('lexical candidates', () =>
        lexicalCandidates(snapshot.lexical, byId, query, scope),
      ),
    };
    const expanded: Candidate[][] = [];
    for (const variant of expansion?.lex ?? []) {
      checkSearchDeadline(deadline);
      expanded.push(lexicalCandidates(snapshot.lexical, byId, variant, scope));
    }
    for (const vector of generatedVectors) {
      checkSearchDeadline(deadline);
      expanded.push(vectorCandidates(snapshot.chunks, vectors, vector, norms, scope));
    }
    const items = timed('item candidates', () =>
      fuseItems(itemCandidates(snapshot, vectors, query, queryVector!, norms, scope)),
    );
    const fused = timed('fusion', () => fuseCandidates(lists, expanded));
    const candidates = rerankPool(fused, items, guaranteedPassages(lists));
    checkSearchDeadline(deadline);
    const degraded: Degradation[] = [];
    let scores: { index: number; score: number }[];
    try {
      scores = await timedAsync('rerank', () =>
        (options.reranking ?? rerank)(
          query,
          candidates.map(({ chunk }) =>
            formattedInput(config.project, chunk, config.embedding.model),
          ),
          config.retrieval?.model ?? DEFAULT_RERANK_MODEL,
          key!,
          { deadline: deadline - RERANK_RESERVE_MS },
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
        ...excerpt(snapshot, chunk, query),
      }));
      endExcerpts();
      checkSearchDeadline(deadline);
      return {
        query,
        paths,
        responseVersion: 2,
        scoreKind: 'ordinal',
        retrievalRevision: RETRIEVAL_REVISION,
        preparedAt: snapshot.preparedAt,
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
    const minimumScore = options.minimumScore ?? MINIMUM_SCORE;
    const abstention =
      options.abstention !== undefined
        ? options.abstention
        : config.embedding.model === DEFAULT_MODEL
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
        const passages = judgePassages(snapshot, ranked, query);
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
        ...excerpt(snapshot, chunk, query, focus),
      }));
    endExcerpts();
    checkSearchDeadline(deadline);
    // Plain literals keep one normalized union type for callers (no spreads).
    if (!results.length)
      return {
        query,
        paths,
        responseVersion: 2,
        scoreKind: 'ordinal',
        retrievalRevision: RETRIEVAL_REVISION,
        preparedAt: snapshot.preparedAt,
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
      responseVersion: 2,
      scoreKind: 'ordinal',
      retrievalRevision: RETRIEVAL_REVISION,
      preparedAt: snapshot.preparedAt,
      expansion: expansion ? summarizeExpansion(expansion) : EXPANSION_OFF,
      judge: judgement,
      cost: cost(),
      found: true,
      // A judged answer is below the rule: the reader should check it.
      confidence: abstained ? ('low' as const) : confidence(topRerank, topCosine, abstention),
      degraded: degraded.length ? degraded : undefined,
      results,
    };
  } catch (error) {
    checkSearchDeadline(deadline);
    throw error;
  }
}
/**
 * Whether the published snapshot still matches the Markdown sources, by
 * content hash; a file whose recorded status still matches is not read. `added` counts files the snapshot lacks: new ones, and ones
 * `prepare` skipped. `unknown`: the sources could not be read (`code`; for
 * SOURCE_INVALID also its `reason`, `files`, `fileCount` and `action`).
 */
export function freshness(root: string, indexed: readonly SourceDocument[]) {
  try {
    const current = sourceHashes(root, indexed);
    const prepared = new Map(indexed.map((document) => [document.source, document.sourceHash]));
    let changed = 0,
      added = 0,
      removed = 0;
    for (const [source, hash] of current) {
      const before = prepared.get(source);
      if (before === undefined) added++;
      else if (before !== hash) changed++;
    }
    for (const source of prepared.keys()) if (!current.has(source)) removed++;
    return {
      status: changed + added + removed ? ('stale' as const) : ('fresh' as const),
      changed,
      added,
      removed,
    };
  } catch (error) {
    // The same offending paths and reasons as prepare's SOURCE_INVALID.
    const { code, action, reason, files, fileCount } = describeError(error);
    return {
      status: 'unknown' as const,
      code,
      ...(files ? { reason, files, fileCount, action } : {}),
    };
  }
}
export async function status(
  root: string,
  config: Config,
  credentials: () => ReturnType<typeof credentialStatus> = credentialStatus,
) {
  const index = await withIndexLock(root, () => {
    const snapshot = readSnapshot(root, config);
    const loaded = loadVectors(root, snapshot, true);
    return {
      sources: snapshot.sources,
      project: config.project,
      preparedAt: snapshot.preparedAt,
      documents: snapshot.documents,
      chunks: snapshot.chunks.length,
      items: snapshot.items.length,
      vectors: loaded.vectors.size,
      missingVectors: loaded.missingVectors,
      schemaVersion: snapshot.schemaVersion,
      lexicalProfile: snapshot.lexical.profile,
      profile: snapshot.profile.profile,
    };
  });
  const { sources, ...counts } = index;
  return {
    ...counts,
    freshness: freshness(root, sources),
    sourceWalk: sourceWalk(root),
    credentials: credentials(),
  };
}
export async function gc(root: string, config: Config) {
  return withIndexLock(root, () => collect(root, readSnapshot(root, config)));
}
