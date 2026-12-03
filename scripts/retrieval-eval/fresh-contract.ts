import { check, hash, object } from '@/scripts/retrieval-eval/corpus';
import { validatePrices, type Prices } from '@/scripts/retrieval-eval/fresh-cost';
import type { Labels, Question, Slice } from '@/scripts/retrieval-eval/labels';

// Same slice mix as the original 50 held-out questions.
export const FRESH_ALLOCATION: Record<Slice, number> = {
  paraphrase: 12,
  identifiers: 9,
  ambiguous: 6,
  suffix: 6,
  facets: 6,
  unanswerable: 11,
};
export const FRESH_QUESTIONS = 50;
export const FRESH_ANSWERABLE = 39;

export type FreshGates = {
  counts: {
    questions: number;
    answerable: number;
    unanswerable: number;
    observationsPerSystemPerQuestion: number;
  };
  quality: {
    bootstrap: { seed: number; samples: number; interval: number };
    baseline: {
      useful8MinimumMeanDelta: number;
      unitNoveltyNdcg8MinimumMeanDelta: number;
      bothMinimumLower95: number;
    };
    identifiers: { useful8MinimumMeanDeltaVersusBaseline: number };
    unanswerable: {
      maximumNonemptyCount: number;
      maximumMisleadingCount: number;
      maximumNonemptyDeltaVersusBaseline: number;
      maximumMisleadingDeltaVersusBaseline: number;
    };
  };
  performance: {
    proposalProcessElapsedP95Ms: number;
    proposalRequestCostP95Usd: number;
    maximumFailedProposalQueries: number;
    maximumCostBoundViolations: number;
  };
};
/**
 * Git object IDs of the measured product build: the product source, its
 * dependency manifests, the search observer and the excerpt mapper. `null`
 * until the single "pin product" commit fills them in; a run refuses an
 * unpinned freeze.
 */
export const PIN_PATHS = {
  srcTree: 'src',
  packageJson: 'package.json',
  bunLock: 'bun.lock',
  observer: 'scripts/retrieval-eval/proposal-observation.ts',
  excerpts: 'scripts/retrieval-eval/proposal.ts',
} as const;
export type PinKey = keyof typeof PIN_PATHS;
export type ProductPin = Record<PinKey, string | null>;
export const PIN_KEYS = Object.keys(PIN_PATHS) as PinKey[];
/**
 * SHA-256 of `docs/evaluation/retrieval-v2-fresh-freeze.json`. The run config
 * must name the same digest. Only the "pin product" commit may change both.
 */
export const FRESH_FREEZE_SHA256 =
  '921028e37347b574d31a67fb6ae77539054d083f816a2dd80d58fc7f380c4594';
/**
 * SHA-256 of `docs/evaluation/retrieval-v2-heldout3-freeze.json`, the third
 * held-out set. Only its "pin product" commit may change it.
 */
export const HELDOUT3_FREEZE_SHA256 =
  'ee1b7ed8e7b4bf20999a72c660d1cf89b46f262f054d700acd041853f1f096a2';

export type Evaluation = 'retrieval-v2-fresh' | 'retrieval-v2-heldout3';
/**
 * Each frozen held-out evaluation shares the runner, the gates and the cost
 * model, and has its own freeze, labels, digest and question namespace.
 */
export type EvaluationProfile = {
  evaluation: Evaluation;
  freeze: string;
  document: string;
  freezeSha256: string;
  familyPrefix: string;
  idPattern: RegExp;
  /**
   * The fresh freeze fixed the proposal's revision name and score cutoff. The
   * third set leaves them to the pinned build, which may change them (U15).
   */
  fixedRevision: boolean;
};
export const PROFILES: Record<Evaluation, EvaluationProfile> = {
  'retrieval-v2-fresh': {
    evaluation: 'retrieval-v2-fresh',
    freeze: 'docs/evaluation/retrieval-v2-fresh-freeze.json',
    document: 'docs/evaluation/retrieval-v2-fresh-freeze.md',
    freezeSha256: FRESH_FREEZE_SHA256,
    familyPrefix: 'fresh-',
    idPattern: /^[a-z][0-9]{2}$/,
    fixedRevision: true,
  },
  'retrieval-v2-heldout3': {
    evaluation: 'retrieval-v2-heldout3',
    freeze: 'docs/evaluation/retrieval-v2-heldout3-freeze.json',
    document: 'docs/evaluation/retrieval-v2-heldout3-freeze.md',
    freezeSha256: HELDOUT3_FREEZE_SHA256,
    familyPrefix: 'heldout3-',
    idPattern: /^g[0-9]{2}$/,
    fixedRevision: false,
  },
};
export function profileForFreeze(path: string): EvaluationProfile {
  const profile = Object.values(PROFILES).find((p) => p.freeze === path);
  check(profile, `Unknown held-out freeze: ${path}`);
  return profile;
}

export type FreshFreeze = {
  version: 1;
  evaluation: Evaluation;
  corpus: { path: string; sha256: string };
  labels: { path: string; sha256: string };
  comparators: Record<string, unknown>;
  systems: {
    baseline: { commit: string; embeddingModel: string };
    proposal: {
      /** Fixed only by the fresh freeze; otherwise the pinned build decides. */
      retrievalRevision?: string;
      embeddingModel: string;
      expansionModel: string;
      rerankModel: string;
      minimumScore?: number;
      build: ProductPin;
    };
  };
  gates: FreshGates;
  spending: {
    capUsd: number;
    prices: Prices;
    reservations: {
      proposalSearchUsd: number;
      baselineSearchUsd: number;
      prepareBytesMultiplier: number;
    };
  };
  execution: {
    timeoutMs: number;
    prepareAttempts: number;
    order: string;
  };
};

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((v) => typeof v === 'string' && v.length > 0) &&
  new Set(value).size === value.length;
const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/**
 * The fresh set reuses the original question schema with split `held-out`, so
 * the unchanged common scorer applies. Families carry a `fresh-` prefix and
 * may not repeat: each question is its own intent.
 */
export function validateFreshLabels(
  value: unknown,
  sources: Map<string, string>,
  require: 'draft' | 'reviewed' = 'reviewed',
  profile: EvaluationProfile = PROFILES['retrieval-v2-fresh'],
): Labels {
  const root = object(value);
  check(
    root.version === 1 &&
      (root.status === 'draft' || root.status === 'reviewed') &&
      Array.isArray(root.questions) &&
      Array.isArray(root.reviews),
    'Invalid fresh labels',
  );
  const reviewers = new Set<string>();
  for (const item of root.reviews) {
    const r = object(item);
    check(
      (r.kind === 'human' || r.kind === 'agent') && nonempty(r.reviewer) && nonempty(r.revision),
      'Invalid review record',
    );
    reviewers.add(r.reviewer);
  }
  if (require === 'reviewed')
    check(
      root.status === 'reviewed' && reviewers.size >= 2 && nonempty(root.adjudication),
      'Two distinct reviews and adjudication required',
    );
  const ids = new Set<string>(),
    families = new Set<string>();
  const counts = new Map<string, number>();
  for (const item of root.questions) {
    const q = object(item);
    for (const key of ['id', 'project', 'question', 'family', 'reason'])
      check(nonempty(q[key]), `Invalid ${key}`);
    check(profile.idPattern.test(String(q.id)) && !ids.has(String(q.id)), 'Duplicate/unsafe ID');
    ids.add(String(q.id));
    check(
      String(q.family).startsWith(profile.familyPrefix) && !families.has(String(q.family)),
      'Fresh families must be unique and prefixed',
    );
    families.add(String(q.family));
    check(q.split === 'held-out', 'Fresh questions use the held-out split');
    check(
      typeof q.slice === 'string' &&
        Object.hasOwn(FRESH_ALLOCATION, q.slice) &&
        strings(q.secondary) &&
        q.secondary.every((s) => Object.hasOwn(FRESH_ALLOCATION, s)),
      'Invalid slices',
    );
    check(typeof q.answerable === 'boolean' && strings(q.facets), 'Invalid question');
    const facets = q.facets as string[];
    check(q.answerable === (q.slice !== 'unanswerable'), 'Answerability/slice mismatch');
    check(
      [...sources.keys()].some((key) => key.startsWith(`${q.project}/`)),
      'Unknown project',
    );
    counts.set(String(q.slice), (counts.get(String(q.slice)) ?? 0) + 1);
    check(Array.isArray(q.evidence), 'Invalid evidence');
    const evidenceIds = new Set<string>(),
      spans = new Set<string>();
    for (const item of q.evidence) {
      const e = object(item);
      check(nonempty(e.id) && !evidenceIds.has(e.id), 'Duplicate evidence ID');
      evidenceIds.add(e.id);
      check(nonempty(e.source) && nonempty(e.reason), 'Invalid evidence');
      const text = sources.get(`${q.project}/${e.source}`);
      check(
        text !== undefined &&
          Number.isSafeInteger(e.start) &&
          Number.isSafeInteger(e.end) &&
          Number(e.start) >= 0 &&
          Number(e.end) > Number(e.start) &&
          Number(e.end) <= Array.from(text).length,
        'Invalid evidence span',
      );
      check(e.grade === 1 || e.grade === 2, 'Fresh evidence is positive (grade 1 or 2)');
      check(
        strings(e.facets) && e.facets.length > 0 && e.facets.every((f) => facets.includes(f)),
        'Unknown facet',
      );
      const span = `${e.source}/${e.start}/${e.end}`;
      check(!spans.has(span), 'Duplicate evidence unit');
      spans.add(span);
    }
    const evidence = q.evidence as Question['evidence'];
    if (q.answerable) {
      check(q.facets.length > 0, 'Answerable question needs facets');
      check(
        evidence.some((e) => e.grade === 2),
        'Answerable question needs direct evidence',
      );
      check(
        q.facets.every((f) => evidence.some((e) => e.facets.includes(f))),
        'Uncovered facet',
      );
    } else
      check(q.facets.length === 0 && evidence.length === 0, 'Unsupported question has evidence');
  }
  for (const [slice, total] of Object.entries(FRESH_ALLOCATION))
    check(counts.get(slice) === total, `Wrong fresh allocation: ${slice}`);
  check(root.questions.length === FRESH_QUESTIONS, 'Wrong fresh question total');
  return value as Labels;
}

/** The numerical contract is fixed: a changed value is a different evaluation. */
export function validateFreshFreeze(
  value: unknown,
  profile: EvaluationProfile = PROFILES['retrieval-v2-fresh'],
): FreshFreeze {
  const root = object(value);
  check(root.version === 1 && root.evaluation === profile.evaluation, 'Invalid fresh freeze');
  for (const key of ['corpus', 'labels']) {
    const bound = object(root[key]);
    check(nonempty(bound.path) && digest(bound.sha256), `Invalid ${key} binding`);
  }
  const g = object(root.gates),
    counts = object(g.counts),
    quality = object(g.quality),
    performance = object(g.performance);
  const boot = object(quality.bootstrap),
    baseline = object(quality.baseline),
    identifiers = object(quality.identifiers),
    unsupported = object(quality.unanswerable);
  check(
    counts.questions === 50 &&
      counts.answerable === 39 &&
      counts.unanswerable === 11 &&
      counts.observationsPerSystemPerQuestion === 1,
    'Changed frozen counts',
  );
  check(
    boot.seed === 20260905 && boot.samples === 2000 && boot.interval === 0.95,
    'Changed bootstrap',
  );
  check(
    baseline.useful8MinimumMeanDelta === 0.05 &&
      baseline.unitNoveltyNdcg8MinimumMeanDelta === 0.05 &&
      baseline.bothMinimumLower95 === 0,
    'Changed quality gate',
  );
  check(
    identifiers.useful8MinimumMeanDeltaVersusBaseline === 0 &&
      unsupported.maximumNonemptyCount === 1 &&
      unsupported.maximumMisleadingCount === 0 &&
      unsupported.maximumNonemptyDeltaVersusBaseline === 0 &&
      unsupported.maximumMisleadingDeltaVersusBaseline === 0,
    'Changed harm/identifier gate',
  );
  check(
    performance.proposalProcessElapsedP95Ms === 15000 &&
      performance.proposalRequestCostP95Usd === 0.002 &&
      performance.maximumFailedProposalQueries === 1 &&
      performance.maximumCostBoundViolations === 0,
    'Changed performance gate',
  );
  check(Object.keys(g).sort().join() === 'counts,performance,quality', 'Unknown gate group');
  const comparators = object(root.comparators);
  check(
    object(comparators.baseline).included === true && object(comparators.qmd).included === false,
    'Comparator set changed',
  );
  const systems = object(root.systems),
    base = object(systems.baseline),
    proposal = object(systems.proposal);
  check(
    base.commit === '9670f625661e46935ec1523bb70c6dd8b35d48e4' &&
      base.embeddingModel === 'openai/text-embedding-3-small',
    'Changed baseline pin',
  );
  // Models stay frozen in every profile: the cost bounds price them.
  check(
    proposal.embeddingModel === 'qwen/qwen3-embedding-8b' &&
      proposal.expansionModel === 'openai/gpt-5.6-luna' &&
      proposal.rerankModel === 'voyageai/rerank-2.5',
    'Changed proposal contract',
  );
  check(
    profile.fixedRevision
      ? proposal.retrievalRevision === 'qwen-luna-voyage-v2' &&
          proposal.minimumScore === 0.435546875
      : Object.keys(proposal).sort().join() === 'build,embeddingModel,expansionModel,rerankModel',
    'Changed proposal contract',
  );
  const build = object(proposal.build);
  check(
    Object.keys(build).sort().join() === [...PIN_KEYS].sort().join() &&
      Object.values(build).every(
        (id) => id === null || (typeof id === 'string' && /^[a-f0-9]{40}$/.test(id)),
      ),
    'Invalid product pin',
  );
  const spending = object(root.spending),
    reservations = object(spending.reservations);
  check(spending.capUsd === 3, 'Changed spending cap');
  const prices = validatePrices(spending.prices);
  check(
    prices.embedding[base.embeddingModel as string] !== undefined &&
      prices.embedding[proposal.embeddingModel as string] !== undefined &&
      prices.chat[proposal.expansionModel as string] !== undefined &&
      prices.rerank[proposal.rerankModel as string] !== undefined,
    'Missing frozen price',
  );
  check(
    reservations.proposalSearchUsd === 0.4 &&
      reservations.baselineSearchUsd === 0.001 &&
      reservations.prepareBytesMultiplier === 16,
    'Changed spending reservations',
  );
  const execution = object(root.execution);
  check(
    execution.timeoutMs === 60000 && execution.prepareAttempts === 3 && nonempty(execution.order),
    'Changed execution contract',
  );
  return value as FreshFreeze;
}

/** Bind by content, not commit: a rebase must not change what was frozen. */
export function requireProductPin(pin: ProductPin): Record<PinKey, string> {
  check(
    PIN_KEYS.every((key) => pin[key] !== null),
    'The freeze has no product pin yet; commit the pin before a fresh run',
  );
  return pin as Record<PinKey, string>;
}

export function verifyFrozenBytes(bytes: Uint8Array | string, expected: string, what: string) {
  check(digest(expected), `Missing expected ${what} digest`);
  check(hash(bytes) === expected, `${what} differs from the frozen bytes`);
}
