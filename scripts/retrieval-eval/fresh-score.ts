import { scoreCommon, validateCommon } from '@/scripts/retrieval-eval/common';
import { check } from '@/scripts/retrieval-eval/corpus';
import { chargeTotal, type Charge } from '@/scripts/retrieval-eval/fresh-cost';
import type { FreshFreeze } from '@/scripts/retrieval-eval/fresh-contract';
import type { Question } from '@/scripts/retrieval-eval/labels';
import { compare, summarize, type Measurement } from '@/scripts/retrieval-eval/report';
import type { Excerpt } from '@/scripts/retrieval-eval/scoring';

export type FreshSystem = 'baseline' | 'proposal';
/**
 * `actual`: the command ran and its result was published.
 * `interrupted`: a claim exists without a result; the unit is never repeated.
 * `not-run`: the spending cap stopped the run before this unit.
 */
export type FreshObservation = {
  question: string;
  system: FreshSystem;
  kind: 'actual' | 'interrupted' | 'not-run';
  elapsedMs: number | null;
  failed: boolean;
  excerpts: Excerpt[];
  charge: Charge | null;
};
type Status = 'PASS' | 'FAIL' | 'INCONCLUSIVE';

/** Nearest-rank quantile over every value, matching the original report. */
export const nearestRank = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]! : null;
};

export function computeFresh(
  freeze: FreshFreeze,
  freezeSha256: string,
  questions: Question[],
  reviewValue: unknown,
  expectedReviewHashes: Record<string, string>,
  sources: Map<string, string>,
  observations: FreshObservation[],
  spending: { capUsd: number; chargedUsd: number; stopped: boolean },
  setupCharges: Charge[],
) {
  check(questions.length === freeze.gates.counts.questions, 'Changed question count');
  const review = validateCommon(reviewValue, questions, sources, expectedReviewHashes, {
    split: 'held-out',
    freezeHash: freezeSha256,
  });
  const keys = new Set<string>();
  for (const row of observations) {
    check(
      questions.some((q) => q.id === row.question),
      'Observation for unknown question',
    );
    const key = `${row.system}/${row.question}`;
    check(!keys.has(key), 'Duplicate observation');
    keys.add(key);
    check(!row.failed || row.excerpts.length === 0, 'Failed observation has scored excerpts');
    check(row.kind === 'actual' || row.failed, 'Missing observation must count as failed');
  }
  const cohorts = {} as Record<
    FreshSystem,
    { rows: Measurement[]; observations: FreshObservation[]; summary: ReturnType<typeof summarize> }
  >;
  for (const system of ['baseline', 'proposal'] as const) {
    const selected = questions.map(
      (q) =>
        observations.find((r) => r.system === system && r.question === q.id) ?? {
          question: q.id,
          system,
          kind: 'not-run' as const,
          elapsedMs: null,
          failed: true,
          excerpts: [],
          charge: null,
        },
    );
    // Missing work keeps its place: it scores as a failure and blocks completion.
    const rows = selected.map((row, i) => ({
      question: row.question,
      repetition: 0,
      elapsedMs: row.elapsedMs ?? 0,
      metrics: scoreCommon(questions[i]!, row.excerpts, row.failed, review),
    }));
    cohorts[system] = {
      rows,
      observations: selected,
      summary: summarize(questions, rows, 1),
    };
  }
  const comparison = compare(
    questions,
    cohorts.baseline.rows,
    cohorts.proposal.rows,
    1,
    freeze.gates.quality.bootstrap.seed,
  );
  const checks: { id: string; status: Status; evidence: unknown }[] = [];
  const add = (id: string, status: Status, evidence: unknown) =>
    checks.push({ id, status, evidence });
  const incomplete = (['baseline', 'proposal'] as const).flatMap((system) =>
    cohorts[system].observations
      .filter((r) => r.kind !== 'actual')
      .map((r) => ({ system, question: r.question, kind: r.kind })),
  );
  const unresolved = (['baseline', 'proposal'] as const).flatMap((system) =>
    cohorts[system].rows
      .filter((r) => r.metrics.unresolved)
      .map((r) => ({ system, question: r.question })),
  );
  add('completion', incomplete.length || unresolved.length ? 'INCONCLUSIVE' : 'PASS', {
    expectedObservations: questions.length * 2,
    missing: incomplete,
    unresolvedRenderings: unresolved,
    baselineFailures: cohorts.baseline.observations
      .filter((r) => r.kind === 'actual' && r.failed)
      .map((r) => r.question),
    baselineFailureTreatment:
      'A failed baseline search scores zero quality and does not block completion. On an unsupported question it has no nonempty or misleading value, so those two checks are inconclusive',
    spending,
  });
  const gates = freeze.gates;
  for (const metric of ['useful8', 'ndcg8'] as const) {
    const c = comparison[metric]!,
      margin =
        metric === 'useful8'
          ? gates.quality.baseline.useful8MinimumMeanDelta
          : gates.quality.baseline.unitNoveltyNdcg8MinimumMeanDelta;
    add(
      `baseline.${metric}`,
      !c.paired || c.missingQueries
        ? 'INCONCLUSIVE'
        : c.paired.meanDelta >= margin &&
            c.paired.interval95[0]! >= gates.quality.baseline.bothMinimumLower95
          ? 'PASS'
          : 'FAIL',
      {
        ...c,
        minimumMeanDelta: margin,
        minimumLower95: gates.quality.baseline.bothMinimumLower95,
      },
    );
  }
  const baseIds = cohorts.baseline.summary.slices.identifiers!.metrics.useful8,
    propIds = cohorts.proposal.summary.slices.identifiers!.metrics.useful8;
  add(
    'identifierUseful8',
    baseIds.missingQueries ||
      propIds.missingQueries ||
      baseIds.mean === null ||
      propIds.mean === null
      ? 'INCONCLUSIVE'
      : propIds.mean - baseIds.mean >=
          gates.quality.identifiers.useful8MinimumMeanDeltaVersusBaseline
        ? 'PASS'
        : 'FAIL',
    { baseline: baseIds, proposal: propIds },
  );
  const expected = gates.counts.unanswerable;
  for (const metric of ['nonempty', 'misleading'] as const) {
    const measured = cohorts.proposal.rows.filter((r) => r.metrics[metric] !== null),
      peers = cohorts.baseline.rows.filter((r) => r.metrics[metric] !== null);
    const count = measured.reduce((n, r) => n + r.metrics[metric]!, 0),
      baselineCount = peers.reduce((n, r) => n + r.metrics[metric]!, 0);
    const limits = gates.quality.unanswerable;
    const maximum =
      metric === 'nonempty' ? limits.maximumNonemptyCount : limits.maximumMisleadingCount;
    const maximumDelta =
      metric === 'nonempty'
        ? limits.maximumNonemptyDeltaVersusBaseline
        : limits.maximumMisleadingDeltaVersusBaseline;
    add(
      `unsupported.${metric}`,
      count > maximum
        ? 'FAIL'
        : measured.length !== expected || peers.length !== expected
          ? 'INCONCLUSIVE'
          : count - baselineCount <= maximumDelta
            ? 'PASS'
            : 'FAIL',
      {
        count,
        maximum,
        baselineCount,
        maximumDelta,
        knownQueries: measured.length,
        expectedQueries: expected,
        failedQueries: cohorts.proposal.summary.overall.unanswerableFailures,
      },
    );
  }
  const proposal = cohorts.proposal.observations;
  const actual = proposal.filter((r) => r.kind === 'actual');
  const p95 = nearestRank(
    actual.map((r) => r.elapsedMs!),
    0.95,
  );
  add(
    'processLatencyP95',
    actual.length !== questions.length
      ? 'INCONCLUSIVE'
      : p95! <= gates.performance.proposalProcessElapsedP95Ms
        ? 'PASS'
        : 'FAIL',
    {
      observedMs: p95,
      maximumMs: gates.performance.proposalProcessElapsedP95Ms,
      samples: actual.length,
      scope: 'Whole observer process per question, including failures',
    },
  );
  const charges = actual.map((r) => r.charge);
  const costs = charges.map((c) => (c ? chargeTotal(c) : Number.POSITIVE_INFINITY));
  const costP95 = nearestRank(costs, 0.95);
  add(
    'requestCostP95',
    actual.length !== questions.length
      ? 'INCONCLUSIVE'
      : costP95! <= gates.performance.proposalRequestCostP95Usd
        ? 'PASS'
        : 'FAIL',
    {
      observedUsd: costP95,
      maximumUsd: gates.performance.proposalRequestCostP95Usd,
      rule: 'Known billed cost, plus the frozen upper bound for each attempt without a known cost',
      knownUsd: charges.reduce((n, c) => n + (c?.knownUsd ?? 0), 0),
      boundedUsd: charges.reduce((n, c) => n + (c?.boundedUsd ?? 0), 0),
      unknownAttempts: charges.reduce((n, c) => n + (c?.unknownAttempts ?? 0), 0),
      unaccountedSearches: charges.filter((c) => c === null).length,
    },
  );
  const searchViolations = charges.reduce((n, c) => n + (c?.boundViolations ?? 0), 0),
    prepareViolations = setupCharges.reduce((n, c) => n + c.boundViolations, 0);
  const violations = searchViolations + prepareViolations;
  add(
    'costBoundViolations',
    violations <= gates.performance.maximumCostBoundViolations ? 'PASS' : 'FAIL',
    {
      violations,
      searchViolations,
      prepareViolations,
      maximum: gates.performance.maximumCostBoundViolations,
    },
  );
  const failures = proposal.filter((r) => r.failed).length;
  add(
    'failedQueries',
    failures <= gates.performance.maximumFailedProposalQueries ? 'PASS' : 'FAIL',
    {
      failed: failures,
      maximum: gates.performance.maximumFailedProposalQueries,
      notExecuted: proposal.filter((r) => r.kind !== 'actual').length,
    },
  );
  return {
    version: 1,
    evaluation: freeze.evaluation,
    freezeSha256,
    protocol: review.protocol,
    cohorts: {
      baseline: { summary: cohorts.baseline.summary },
      proposal: { summary: cohorts.proposal.summary },
    },
    comparison,
    checks,
    decision: checks.every((c) => c.status === 'PASS')
      ? ('PASS' as const)
      : ('NO_ROLLOUT' as const),
  };
}
