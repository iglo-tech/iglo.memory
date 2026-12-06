// Capture the per-candidate scores that abstention rules are fitted on: one real
// production search per question (paid: about $0.00075 each), with abstention
// and the score cutoff turned off so every candidate's rerank score is kept.
// Billed cost comes from each response's `usage.cost`; attempts without one are
// counted as unknown, never as zero.
//
// Paid calls go through the paid-call cache (IGLO_MEMORY_CACHE_DIR, as in the
// CLI), so a repeated capture costs nothing. An evaluation variant comes from
// IGLO_EVAL_EXPANSION_MODEL and IGLO_EVAL_RERANK_MODEL (a model ID, or `off`),
// as in fresh-run.ts. Each capture records the search time, the expansion time,
// the model that answered the expansion and the billed cost per call type;
// times are only meaningful when nothing was cached.
//
// Usage:
//   bun scripts/retrieval-eval/abstention-capture.ts OUT.json QUESTIONS PROJECT=ROOT... [--only ID,ID]
// QUESTIONS is a .jsonl file ({id, query} per line; one project) or a labels
// JSON file ({questions: [{id, project, question}]}). Each ROOT must already be
// prepared (`iglo.memory prepare`). Completed questions already in OUT are kept
// and skipped, so an interrupted capture resumes without paying twice.
import { EXPANSION_ENABLED, JUDGE_EFFORT, JUDGE_MODEL, readConfig } from '@/src/config';
import { requireCredential } from '@/src/credentials';
import { judge } from '@/src/judge';
import { questionKind } from '@/src/question';
import { embed } from '@/src/embedding';
import { expand } from '@/src/expansion';
import { rerank } from '@/src/rerank';
import { formattedInput, type Chunk } from '@/src/chunks';
import { queryTerms, stem, tokenize } from '@/src/lexical';
import { cacheDirectory, costSince, PaidCache } from '@/src/paid-cache';
import {
  abstains,
  ABSTENTION,
  itemCandidates,
  judgePassages,
  MINIMUM_SCORE,
  originalCandidates,
  search,
} from '@/src/search';
import type { Index, StoredChunk, StoredItem } from '@/src/store';
import { buildIndex } from '@/src/build-index';
import { budgetFor } from '@/src/token-budget';
import {
  proposalObserver,
  variantFromEnvironment,
  variantOptions,
  type ProposalVariant,
} from '@/scripts/retrieval-eval/proposal-observation';

export type CapturedCandidate = {
  passageId: string;
  source: string;
  startLine: number;
  endLine: number;
  rerank: number;
  cosine: number;
  /** Rank in the original question's vector and BM25 lists (top 40), or null. */
  vectorRank: number | null;
  lexicalRank: number | null;
  /** BM25 score (src/lexical.ts), or null outside the lexical top 40. */
  lexicalScore: number | null;
  /** Content terms of the question (`queryTerms`) in the passage, as a word or a stem. */
  matchedTerms?: number;
  /**
   * Set for a list item or table row (src/chunks.ts, `chunkItems`): its
   * passage. Its ranks are in the item lists, and its rerank score counts for
   * that passage.
   */
  parent?: string;
};
export type Capture = {
  id: string;
  project: string;
  query: string;
  failed: string | null;
  knownCost: number;
  unknownCosts: number;
  /** The variant searched; an unset field is the product's own stage. */
  variant?: ProposalVariant;
  /** Whole search, and the expansion and rerank stages alone (null when one never ran). */
  elapsedMs?: number;
  expansionMs?: number | null;
  rerankMs?: number | null;
  /** The `model` field of the expansion response, when one was sent upstream. */
  expansionModel?: string | null;
  /** Billed cost and cached or paid calls per call type (src/paid-cache.ts). */
  usage?: ReturnType<typeof costSince>;
  expansion: unknown;
  topCosine: number;
  cosineMean: number;
  cosineSd: number;
  topLexical: number | null;
  /** Best cosine of the original question over items; null without items. */
  topItemCosine?: number | null;
  /** Content terms of the question after filler words are dropped (src/lexical.ts). */
  contentTerms?: number;
  /** Fused candidates in rerank order (highest first), as search scored them. */
  candidates: CapturedCandidate[];
  /**
   * The answer judge's verdict, asked whenever the shipped rule abstains and the
   * best passage passes the score cutoff (the widest grey zone; a report can
   * narrow it). `answering`: the passages it quoted. Absent when not asked.
   */
  judge?: {
    model: string;
    effort: string;
    status: 'answered' | 'not_answered' | 'failed';
    reason?: string;
    answering: string[];
    unquoted: number;
    passages: number;
    ms: number;
    spentUsd: number;
  };
  /** The top eight by rerank score, as displayed, before any cutoff or abstention. */
  results: {
    passageId: string;
    source: string;
    startLine?: number;
    endLine?: number;
    snippet: string;
    snippetSpan: { start: number; end: number; startLine: number; endLine: number };
  }[];
};

type Question = { id: string; project: string; query: string };

/** Reranked passages without items, in rerank order: what abstention reads. */
export const passageCandidates = (capture: Capture) =>
  capture.candidates.filter((c) => c.parent === undefined);
/** Best rerank score per passage, an item counting for its passage (as displayed). */
export function familyScores(capture: Capture) {
  const scores = new Map<string, number>();
  for (const c of capture.candidates) {
    const id = c.parent ?? c.passageId;
    scores.set(id, Math.max(scores.get(id) ?? Number.NEGATIVE_INFINITY, c.rerank));
  }
  return scores;
}

/** How many of `terms` occur in the passage's body, headings or path as a word or a stem. */
export function matchedTerms(chunk: Chunk, terms: string[]) {
  const words = new Set([
    ...tokenize(chunk.text),
    ...tokenize(chunk.headings.join('\n')),
    ...tokenize(chunk.source),
  ]);
  const stems = new Set([...words].map(stem));
  return terms.filter((term) => words.has(term) || (stem(term) && stems.has(stem(term)))).length;
}
/**
 * Asks the judge as search would, through the same cache, when the shipped rule
 * abstains and the best passage passes the score cutoff. The model and effort
 * come from IGLO_EVAL_JUDGE_MODEL and IGLO_EVAL_JUDGE_EFFORT (default: the
 * product's). Its time is reported apart from the search's.
 */
async function judgeCapture(
  snapshot: Index,
  query: string,
  candidates: CapturedCandidate[],
  cache: PaidCache,
  original: { vector: { score: number }[] },
): Promise<Capture['judge']> {
  const top = candidates.find((c) => c.parent === undefined)?.rerank ?? 0;
  const topCosine = original.vector[0]?.score ?? 0;
  if (!abstains(top, topCosine, ABSTENTION, questionKind(query)) || top < MINIMUM_SCORE)
    return undefined;
  const chunks = new Map(snapshot.chunks.map((c) => [c.passageId, c]));
  const items = new Map(snapshot.items.map((i) => [i.passageId, i]));
  const ranked: { chunk: StoredChunk; focus?: StoredItem; score: number }[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const id = c.parent ?? c.passageId;
    if (seen.has(id)) continue;
    seen.add(id);
    ranked.push({
      chunk: chunks.get(id)!,
      ...(c.parent ? { focus: items.get(c.passageId)! } : {}),
      score: c.rerank,
    });
  }
  const passages = judgePassages(snapshot, ranked, query);
  const model = process.env.IGLO_EVAL_JUDGE_MODEL || JUDGE_MODEL;
  const effort = process.env.IGLO_EVAL_JUDGE_EFFORT || JUDGE_EFFORT;
  const before = cache.mark().judge.usd;
  const began = performance.now();
  try {
    const { answering, unquoted } = await judge(
      query,
      passages,
      requireCredential(),
      { deadline: performance.now() + 30_000 },
      cache.fetch(fetch),
      model,
      effort,
    );
    return {
      model,
      effort,
      status: answering.length ? 'answered' : 'not_answered',
      answering: answering.map((i) => ranked[i]!.chunk.passageId),
      unquoted,
      passages: passages.length,
      ms: performance.now() - began,
      spentUsd: cache.stats.judge.usd - before,
    };
  } catch (error) {
    return {
      model,
      effort,
      status: 'failed',
      reason:
        error instanceof Error
          ? ('code' in error && String(error.code)) || error.message
          : 'FAILED',
      answering: [],
      unquoted: 0,
      passages: passages.length,
      ms: performance.now() - began,
      spentUsd: cache.stats.judge.usd - before,
    };
  }
}
export async function readQuestions(path: string, projects: string[]): Promise<Question[]> {
  const text = await Bun.file(path).text();
  if (path.endsWith('.jsonl')) {
    if (projects.length !== 1) throw new Error('A .jsonl question file needs exactly one project');
    return text
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => {
        const value = JSON.parse(line);
        return { id: value.id, project: projects[0]!, query: value.query };
      });
  }
  return JSON.parse(text).questions.map((q: { id: string; project: string; question: string }) => ({
    id: q.id,
    project: q.project,
    query: q.question,
  }));
}

export async function captureOne(
  root: string,
  question: Question,
  variant: ProposalVariant = variantFromEnvironment(process.env),
  cache = new PaidCache(cacheDirectory()),
  /** Replaces the variant's reranker, for example to replay recorded scores. */
  reranker?: typeof rerank,
): Promise<Capture> {
  const config = readConfig(root);
  // Evaluation corpora are prepared: every unit has a committed vector.
  const { index: snapshot, vectors, norms } = buildIndex(root, config);
  const units: (Chunk & { parent?: string })[] = [...snapshot.chunks, ...snapshot.items];
  const byInput = new Map(
    units.map((unit) => [formattedInput(config.project, unit, config.embedding.model), unit]),
  );
  const queryInput = budgetFor(config.embedding.model).formatQuery(question.query);
  const observer = proposalObserver(fetch);
  let queryVector: number[] | undefined;
  let scored: { documents: string[]; scores: { index: number; score: number }[] } | undefined;
  const stages = variantOptions(variant);
  const expansionStage =
    stages.expansion !== undefined ? stages.expansion : EXPANSION_ENABLED ? expand : null;
  const mark = cache.mark();
  const started = performance.now();
  let expansionMs: number | null = null;
  let rerankMs: number | null = null;
  const base = {
    id: question.id,
    project: question.project,
    query: question.query,
    variant,
  };
  const measured = () => {
    const chat = observer.requests.find((r) => r.endpoint.endsWith('/chat/completions'));
    const answered = (chat?.response as { model?: unknown } | undefined)?.model;
    return {
      elapsedMs: performance.now() - started,
      expansionMs,
      rerankMs,
      expansionModel: typeof answered === 'string' ? answered : null,
      usage: costSince(cache, mark),
    };
  };
  try {
    const response = await search(
      root,
      config,
      question.query,
      async (inputs, model, key, dimensions, request, _sleep, options) => {
        const result = await embed(inputs, model, key, dimensions, request, undefined, options);
        if (inputs.length === 1 && inputs[0] === queryInput) queryVector ??= result[0];
        return result;
      },
      undefined,
      {
        strict: true,
        // An unset variant runs the product's own stage, which may be off.
        expansion: expansionStage
          ? async (query, key, options, request) => {
              const began = performance.now();
              try {
                return await expansionStage(query, key, options, request);
              } finally {
                expansionMs = performance.now() - began;
              }
            }
          : null,
        reranking: async (query, documents, model, key, options, request) => {
          const began = performance.now();
          const scores = await (reranker ?? stages.reranking ?? rerank)(
            query,
            documents,
            model,
            key,
            options,
            request,
          );
          rerankMs = performance.now() - began;
          scored = { documents, scores };
          return scores;
        },
        minimumScore: Number.NEGATIVE_INFINITY,
        abstention: null,
        cache,
        fetch: observer.fetch,
      },
    );
    if (!queryVector || !scored) throw new Error('Search finished without scores');
    const original = originalCandidates(snapshot, vectors, question.query, queryVector, norms);
    const itemLists = itemCandidates(snapshot, vectors, question.query, queryVector, norms);
    const vectorRank = new Map(
      [original.vector, itemLists.vector].flatMap((list) =>
        list.map((c, i) => [c.chunk.passageId, i + 1] as const),
      ),
    );
    const lexical = new Map(
      [original.lexical, itemLists.lexical].flatMap((list) =>
        list.map((c, i) => [c.chunk.passageId, { rank: i + 1, score: c.score }] as const),
      ),
    );
    const query = Float64Array.from(queryVector);
    let queryNorm = 0;
    for (const value of query) queryNorm += value * value;
    queryNorm = Math.sqrt(queryNorm);
    const cosine = new Map<string, number>();
    for (const chunk of [...snapshot.chunks, ...snapshot.items]) {
      const values = vectors.get(chunk.vector)!;
      let dot = 0,
        size = 0;
      for (let i = 0; i < values.length; i++) {
        dot += values[i]! * query[i]!;
        size += values[i]! * values[i]!;
      }
      cosine.set(chunk.passageId, dot / (Math.sqrt(size) * queryNorm));
    }
    const all = snapshot.chunks.map((chunk) => cosine.get(chunk.passageId)!);
    const mean = all.reduce((sum, v) => sum + v, 0) / all.length;
    const sd = Math.sqrt(all.reduce((sum, v) => sum + (v - mean) ** 2, 0) / all.length);
    const terms = queryTerms(question.query);
    const candidates = scored.scores.map(({ index, score }) => {
      const chunk = byInput.get(scored!.documents[index]!)!;
      return {
        passageId: chunk.passageId,
        source: chunk.source,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        rerank: score,
        cosine: cosine.get(chunk.passageId)!,
        vectorRank: vectorRank.get(chunk.passageId) ?? null,
        lexicalRank: lexical.get(chunk.passageId)?.rank ?? null,
        lexicalScore: lexical.get(chunk.passageId)?.score ?? null,
        matchedTerms: matchedTerms(chunk, terms),
        ...(chunk.parent ? { parent: chunk.parent } : {}),
      };
    });
    const timing = measured();
    const verdict = await judgeCapture(snapshot, question.query, candidates, cache, original);
    return {
      ...base,
      failed: null,
      ...observer.costs(),
      ...timing,
      usage: costSince(cache, mark),
      ...(verdict ? { judge: verdict } : {}),
      expansion: 'expansion' in response ? response.expansion : null,
      topCosine: original.vector[0]?.score ?? 0,
      cosineMean: mean,
      cosineSd: sd,
      topLexical: original.lexical[0]?.score ?? null,
      topItemCosine: itemLists.vector[0]?.score ?? null,
      contentTerms: terms.length,
      candidates,
      results: response.results.map((r) => ({
        passageId: r.passageId,
        source: r.source,
        startLine: r.startLine,
        endLine: r.endLine,
        snippet: r.snippet,
        snippetSpan: r.snippetSpan,
      })),
    };
  } catch (error) {
    return {
      ...base,
      failed:
        error instanceof Error
          ? ('code' in error && String(error.code)) || error.message
          : 'FAILED',
      ...observer.costs(),
      ...measured(),
      expansion: null,
      topCosine: 0,
      cosineMean: 0,
      cosineSd: 0,
      topLexical: null,
      candidates: [],
      results: [],
    };
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const onlyAt = args.indexOf('--only');
  const only = onlyAt >= 0 ? new Set(args.splice(onlyAt, 2)[1]!.split(',')) : null;
  const [out, questionsPath, ...pairs] = args;
  if (!out || !questionsPath || !pairs.length) {
    process.stderr.write(
      'Usage: bun abstention-capture.ts OUT.json QUESTIONS PROJECT=ROOT... [--only ID,ID]\n',
    );
    process.exit(1);
  }
  const roots = new Map(pairs.map((pair) => pair.split('=', 2) as [string, string]));
  const questions = await readQuestions(questionsPath, [...roots.keys()]);
  const file = Bun.file(out);
  const done: Capture[] = (await file.exists()) ? (await file.json()).captures : [];
  const have = new Set(done.filter((c) => !c.failed).map((c) => c.id));
  let known = 0,
    unknown = 0;
  for (const question of questions) {
    if (have.has(question.id) || (only && !only.has(question.id))) continue;
    const root = roots.get(question.project);
    if (!root) throw new Error(`No root for project ${question.project}`);
    const capture = await captureOne(root, question);
    known += capture.knownCost;
    unknown += capture.unknownCosts;
    const index = done.findIndex((c) => c.id === question.id);
    if (index >= 0) done[index] = capture;
    else done.push(capture);
    done.sort((a, b) => a.id.localeCompare(b.id));
    await Bun.write(out, JSON.stringify({ version: 1, captures: done }) + '\n');
    const top = capture.candidates[0];
    process.stderr.write(
      `${question.id} ${capture.failed ?? 'ok'} rerank ${top?.rerank.toFixed(3)} cosine ${capture.topCosine.toFixed(3)} billed $${known.toFixed(6)} unknown ${unknown}\n`,
    );
  }
  process.stderr.write(
    `Billed this run: $${known.toFixed(6)}; attempts without a bill: ${unknown}\n`,
  );
}
