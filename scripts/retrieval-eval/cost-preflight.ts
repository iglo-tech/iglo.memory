// Spending preflight and the per-run cost breakdown for the fresh evaluation.
// The preflight runs before any paid call: it rebuilds every embedding input
// both systems will send, token-counts each against its model limit, skips any
// document that cannot fit, and prices only what the paid-call cache lacks.
import {
  variantOptions,
  type ProposalVariant,
} from '@/scripts/retrieval-eval/proposal-observation';
import { BASELINE_INPUT_TOKENS, baselineSourcedInputs } from '@/scripts/retrieval-eval/corpus-fit';
import type { Prices } from '@/scripts/retrieval-eval/fresh-cost';
import type { FreshSystem } from '@/scripts/retrieval-eval/fresh-score';
import type { Question } from '@/scripts/retrieval-eval/labels';
import { serializedChatTokens } from '@/scripts/retrieval-eval/token-budget';
import { chunkSource, formattedInput } from '@/src/chunks';
import { BASE_URL } from '@/src/embedding';
import { expansionRequest, parseExpansion } from '@/src/expansion';
import { readConfig } from '@/src/config';
import { PaidCache, usd, type CallKind } from '@/src/paid-cache';
import { search } from '@/src/search';
import { budgetFor } from '@/src/token-budget';

export type SkippedDocument = {
  project: string;
  source: string;
  /** The system whose input could not be sent; the document is removed for both. */
  system: FreshSystem;
  reason: 'input_too_large' | 'provider_rejected';
  tokens: number | null;
};
type Priced = { inputs: number; cachedInputs: number; tokens: number; usd: number };
export type Preflight = {
  version: 1;
  skippedDocuments: SkippedDocument[];
  prepare: Record<FreshSystem, Priced>;
  search: Record<FreshSystem, { questions: number; uncachedQuestions: number; usd: number }>;
  estimatedUsd: number;
  rule: string;
};
export type PreflightModels = {
  baseline: string;
  proposal: string;
  /** `null`: the stage is off in this variant and costs nothing. */
  expansion: string | null;
  rerank: string | null;
};
/** Most rerank documents one proposal search sends (src/search.ts). */
const RERANK_DOCUMENTS = 40;
/** Generated variants one expansion may return: two lex, two vec, one HyDE. */
const VARIANTS = 5;

const priced = (): Priced => ({ inputs: 0, cachedInputs: 0, tokens: 0, usd: 0 });

/**
 * Inputs per system and project, with the document each came from. Baseline
 * inputs need the baseline checkout's chunker (`baselineSource`); without it
 * only the proposal is checked.
 */
export async function preflightInputs(
  projects: string[],
  sources: Map<string, string>,
  corpusRoot: string,
  baselineSource: string | undefined,
) {
  const result: Record<FreshSystem, { project: string; source: string; input: string }[]> = {
    baseline: [],
    proposal: [],
  };
  for (const project of projects) {
    if (baselineSource)
      for (const item of await baselineSourcedInputs(
        baselineSource,
        `${corpusRoot}/${project}`,
        project,
      ))
        if (sources.has(`${project}/${item.source}`)) result.baseline.push({ project, ...item });
    const seen = new Set<string>();
    for (const [key, text] of sources) {
      if (!key.startsWith(`${project}/`)) continue;
      const source = key.slice(project.length + 1);
      for (const chunk of chunkSource(project, source, text).chunks) {
        if (seen.has(chunk.chunkHash)) continue;
        seen.add(chunk.chunkHash);
        result.proposal.push({ project, source, input: formattedInput(project, chunk) });
      }
    }
  }
  return result;
}

/**
 * Prices the uncached remainder of a run. Prepare is exact: every input is
 * counted and looked up. A search is priced in full unless its expansion and
 * query embeddings are cached; its rerank, whose documents depend on the
 * prepared index, is always priced here and refined by `searchDryRun`.
 */
export async function preflight(options: {
  projects: string[];
  questions: Question[];
  sources: Map<string, string>;
  corpusRoot: string;
  baselineSource?: string;
  cache: PaidCache;
  prices: Prices;
  models: PreflightModels;
}): Promise<{
  report: Preflight;
  searchUsd: Map<string, { baseline: number; proposal: number }>;
  /** Each baseline input, mapped to its `project/path`. */
  baselineSources: Map<string, string>;
}> {
  const { cache, prices, models } = options;
  const inputs = await preflightInputs(
    options.projects,
    options.sources,
    options.corpusRoot,
    options.baselineSource,
  );
  const counters = {
    baseline: budgetFor(models.baseline),
    proposal: budgetFor(models.proposal),
  };
  const limits = { baseline: BASELINE_INPUT_TOKENS, proposal: counters.proposal.limit };
  const skipped = new Map<string, SkippedDocument>();
  const tokens = new Map<string, number>();
  for (const system of ['baseline', 'proposal'] as const)
    for (const item of inputs[system]) {
      const count = counters[system].count(item.input);
      tokens.set(`${system}\0${item.input}`, count);
      const key = `${item.project}/${item.source}`;
      if (count > limits[system] && !skipped.has(key))
        skipped.set(key, {
          project: item.project,
          source: item.source,
          system,
          reason: 'input_too_large',
          tokens: count,
        });
    }
  const prepare = { baseline: priced(), proposal: priced() };
  const averageTokens = new Map<string, number>();
  for (const system of ['baseline', 'proposal'] as const) {
    const model = models[system];
    const totals = new Map<string, [number, number]>();
    for (const item of inputs[system]) {
      if (skipped.has(`${item.project}/${item.source}`)) continue;
      const count = tokens.get(`${system}\0${item.input}`)!;
      const total = totals.get(item.project) ?? [0, 0];
      totals.set(item.project, [total[0] + count, total[1] + 1]);
      const row = prepare[system];
      row.inputs++;
      if (cache.readVector(model, null, item.input, system === 'proposal' ? 4096 : undefined)) {
        row.cachedInputs++;
        continue;
      }
      row.tokens += count;
    }
    prepare[system].usd = usd(prepare[system].tokens * prices.embedding[model]!);
    if (system === 'proposal')
      for (const [project, [sum, count]] of totals)
        averageTokens.set(project, count ? sum / count : 0);
  }
  const search = {
    baseline: { questions: options.questions.length, uncachedQuestions: 0, usd: 0 },
    proposal: { questions: options.questions.length, uncachedQuestions: 0, usd: 0 },
  };
  const searchUsd = new Map<string, { baseline: number; proposal: number }>();
  const embeddingUsd = (inputs: string[], model: string) =>
    inputs.reduce(
      (sum, input) =>
        sum +
        (cache.readVector(model, null, input)
          ? 0
          : counters[model === models.baseline ? 'baseline' : 'proposal'].count(input) *
            prices.embedding[model]!),
      0,
    );
  for (const question of options.questions) {
    const baseline = embeddingUsd([question.question], models.baseline);
    if (baseline) search.baseline.uncachedQuestions++;
    search.baseline.usd += baseline;
    const budget = counters.proposal;
    const original = budget.formatQuery(question.question);
    let estimate = embeddingUsd([original], models.proposal);
    const payload = models.expansion && expansionRequest(question.question, models.expansion);
    const stored = payload ? cache.lookup(`${BASE_URL}/chat/completions`, payload) : undefined;
    if (!payload || !models.expansion) {
      // Expansion off: the question alone is embedded.
    } else if (stored !== undefined) {
      const expansion = parseExpansion(JSON.parse(stored), question.question, models.expansion);
      estimate += embeddingUsd(
        [...expansion.vec.map((variant) => budget.formatQuery(variant)), ...expansion.hyde],
        models.proposal,
      );
    } else {
      const chat = prices.chat[models.expansion]!;
      estimate +=
        serializedChatTokens(payload) * chat.prompt + payload.max_tokens * chat.completion;
      // Each variant is at most the question plus a short rewrite.
      estimate += VARIANTS * (budget.count(original) + 64) * prices.embedding[models.proposal]!;
    }
    const queryTokens = budget.count(question.question);
    const rerank = models.rerank
      ? RERANK_DOCUMENTS *
        ((averageTokens.get(question.project) ?? 0) + queryTokens) *
        prices.rerank[models.rerank]!
      : 0;
    searchUsd.set(question.id, { baseline, proposal: estimate + rerank });
    if (estimate) search.proposal.uncachedQuestions++;
    search.proposal.usd += estimate + rerank;
  }
  search.baseline.usd = usd(search.baseline.usd);
  search.proposal.usd = usd(search.proposal.usd);
  return {
    report: {
      version: 1,
      skippedDocuments: [...skipped.values()],
      prepare,
      search,
      estimatedUsd: usd(
        prepare.baseline.usd + prepare.proposal.usd + search.baseline.usd + search.proposal.usd,
      ),
      rule: 'Uncached tokens at the frozen prices. A proposal search is priced in full unless its expansion and embeddings are cached; its rerank is priced until a dry run against the prepared index shows it cached.',
    },
    searchUsd,
    baselineSources: new Map(
      inputs.baseline.map((item) => [item.input, `${item.project}/${item.source}`]),
    ),
  };
}

type Counts = { cached: number; paid: number; requests: number; spentUsd: number };
export type CallCounts = Record<CallKind, Counts>;
export type CostRow = {
  system: FreshSystem;
  phase: 'prepare' | 'search';
  calls: CallCounts | null;
  spentUsd: number;
  unknownCostRequests: number;
};
const KINDS: CallKind[] = ['embedding', 'expansion', 'rerank'];
const zero = (): CallCounts =>
  Object.fromEntries(
    KINDS.map((kind) => [kind, { cached: 0, paid: 0, requests: 0, spentUsd: 0 }]),
  ) as CallCounts;
const add = (target: CallCounts, calls: CallCounts) => {
  for (const kind of KINDS)
    for (const key of ['cached', 'paid', 'requests', 'spentUsd'] as const)
      target[kind][key] += calls[kind][key];
};
const round = (calls: CallCounts) => {
  for (const kind of KINDS) calls[kind].spentUsd = usd(calls[kind].spentUsd);
  return calls;
};

/**
 * Cached and paid calls per call type, and dollars actually billed (provider
 * `usage.cost`), per system and phase. Rows without a ledger are counted in
 * `unaccountedUnits`; attempts without a readable bill in `unknownCostRequests`.
 */
export function costBreakdown(rows: CostRow[]) {
  const byCallType = zero();
  const bySystemPhase: Record<string, { spentUsd: number; calls: CallCounts; units: number }> = {};
  let spentUsd = 0,
    unknownCostRequests = 0,
    unaccountedUnits = 0;
  for (const row of rows) {
    const key = `${row.system}/${row.phase}`;
    const group = (bySystemPhase[key] ??= { spentUsd: 0, calls: zero(), units: 0 });
    group.units++;
    spentUsd += row.spentUsd;
    group.spentUsd += row.spentUsd;
    unknownCostRequests += row.unknownCostRequests;
    if (!row.calls) {
      unaccountedUnits++;
      continue;
    }
    add(byCallType, row.calls);
    add(group.calls, row.calls);
  }
  for (const group of Object.values(bySystemPhase)) {
    group.spentUsd = usd(group.spentUsd);
    round(group.calls);
  }
  return {
    version: 1,
    spentUsd: usd(spentUsd),
    unknownCostRequests,
    unaccountedUnits,
    byCallType: round(byCallType),
    bySystemPhase,
    rule: 'spentUsd sums provider-reported usage.cost of upstream attempts. Cached calls cost nothing. Embedding calls count inputs. Attempts without a readable bill are counted, not priced; spending.chargedUsd charges them at their frozen upper bound.',
  };
}

/**
 * Runs one product search against the prepared index with every upstream call
 * refused. It completes only when the paid-call cache answers every call, so
 * the search would cost nothing. Writes nothing to the cache.
 */
export async function searchDryRun(
  root: string,
  question: string,
  cacheDirectory: string,
  variant: ProposalVariant = {},
) {
  const refuse = Object.assign(
    async (): Promise<Response> => {
      throw new Error('Dry run: uncached call');
    },
    { preconnect: fetch.preconnect },
  );
  try {
    // The run's own variant: another model's calls are not the default's.
    // Strict: an uncached rerank fails the run. A degraded result means an
    // uncached call (the judge's) was refused.
    const result = await search(root, readConfig(root), question, undefined, () => 'dry-run', {
      ...variantOptions(variant),
      cache: new PaidCache(cacheDirectory),
      fetch: refuse,
      strict: true,
    });
    return !('degraded' in result && result.degraded);
  } catch {
    return false;
  }
}
