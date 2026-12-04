/**
 * Scores evaluation variants offline from abstention-capture.ts output. No
 * provider calls. A capture keeps every candidate's rerank score and the top
 * eight passages before the cutoff, so any score cutoff and abstention rule can
 * be applied here without searching again.
 *
 * Usage:
 *   bun scripts/retrieval-eval/variant-report.ts [--rule RULE.json] [--judge-zone SCORE,LIFT|off] \
 *     [--g-reference CAPTURES.json] \
 *     [--fresh CONFIG.json --baseline SUMMARY.json --review REVIEW.json] SET=CAPTURES.json...
 *
 * SET is `g` (held-out-3 questions g01-g50) or `f` (fresh questions f01-f50);
 * either needs --fresh, --baseline and --review for its own run, so score g and
 * f in separate invocations. `notes` or `notes-flat` (docs/evaluation/dogfood-pl)
 * also report useful@8 and nDCG@8 over the answerable questions: each evidence
 * snippet is one unit, credited once (unit novelty, gains 0/3, as scoring.ts),
 * and an empty result scores 0. Any other
 * name as `NAME=CAPTURES.json@QUESTIONS.jsonl` for a labelled set whose lines
 * are `{ id, answerable, expected? }`, `expected` being source path prefixes
 * of which at least one should be displayed.
 *
 * - `--rule`: `{ "minimumScore": n, "abstention": { minimumLift, openLift,
 *   topicScore?, strongLift, confidentScore } | null }`. Default: the product's rule. A
 *   capture searched with rerank off always uses no cutoff and no abstention,
 *   as search does for that variant.
 * - `--judge-zone SCORE,LIFT`: where a capture's recorded judge verdict keeps
 *   results the rule abstains on (default: the product's `JUDGE_ZONE`, or the
 *   rule file's `judgeZone`); `--judge-zone off` ignores verdicts.
 * - g or f is scored with computeFresh against the stock baseline of SUMMARY (a
 *   fresh-run observation summary), so `baseline.useful8` and `baseline.ndcg8`
 *   are the release gates' paired deltas. With `--g-reference`, the variant is
 *   also compared with that capture set (same rule), paired per question.
 *   Displayed excerpts that REVIEW never graded count as grade 0 and are
 *   listed, as in rescore.ts.
 *
 * Expansion, latency and cost come from the captures: `failed` by code,
 * `dropped` of all generated strings, and times and billed cost over the
 * captures that paid for at least one call (a cached capture is not timed).
 */
import { join } from 'node:path';
import {
  familyScores,
  passageCandidates,
  type Capture,
} from '@/scripts/retrieval-eval/abstention-capture';
import { check, hash, object, serialize } from '@/scripts/retrieval-eval/corpus';
import { loadFresh, parseFreshConfig } from '@/scripts/retrieval-eval/fresh-run';
import {
  computeFresh,
  nearestRank,
  type FreshObservation,
} from '@/scripts/retrieval-eval/fresh-score';
import { withUngradedAsZero } from '@/scripts/retrieval-eval/rescore';
import type { Excerpt } from '@/scripts/retrieval-eval/scoring';
import { questionKind } from '@/src/question';
import {
  ABSTENTION,
  abstains,
  JUDGE_ZONE,
  judged,
  MINIMUM_SCORE,
  type Abstention,
  type JudgeZone,
} from '@/src/search';

export type Rule = {
  minimumScore: number;
  abstention: Abstention | null;
  /** Fields copied from the shipped rule rather than fitted (variant-fit.ts). */
  unfitted?: string[];
  /**
   * Where a recorded judge verdict (capture.judge) may keep results that the
   * rule abstains on. Absent or null: no judge, as before it existed.
   */
  judgeZone?: JudgeZone | null;
};
export const PRODUCT_RULE: Rule = {
  minimumScore: MINIMUM_SCORE,
  abstention: ABSTENTION,
  judgeZone: JUDGE_ZONE,
};

const repository = join(import.meta.dir, '../..');
const DOGFOOD = join(repository, 'docs/evaluation/dogfood-pl');

/** The passages search would display for this capture under `rule`. */
export function displayed(capture: Capture, rule: Rule) {
  if (capture.failed) return [];
  const effective =
    capture.variant?.rerankModel === null ? { minimumScore: 0, abstention: null } : rule;
  // An item's score counts for its passage (search returns the passage once);
  // abstention reads passage scores only, as search does.
  const score = familyScores(capture);
  const top = passageCandidates(capture)[0]?.rerank ?? 0;
  const kind = questionKind(capture.query);
  // A passage the judge quoted is displayed even below the score cutoff.
  let quoted = new Set<string>();
  if (abstains(top, capture.topCosine, effective.abstention, kind)) {
    const zone = 'judgeZone' in effective ? effective.judgeZone : null;
    if (
      !zone ||
      capture.judge?.status !== 'answered' ||
      !judged(top, capture.topCosine, effective.abstention, kind, zone)
    )
      return [];
    quoted = new Set(capture.judge.answering);
  }
  const shown = capture.results.filter(
    (r) => score.get(r.passageId)! >= effective.minimumScore || quoted.has(r.passageId),
  );
  // Quoted passages first, in rerank order, as search returns them.
  return [
    ...shown.filter((r) => quoted.has(r.passageId)),
    ...shown.filter((r) => !quoted.has(r.passageId)),
  ];
}

const rate = (count: number, total: number) => `${count}/${total}`;

function operations(captures: Capture[]) {
  const failed: Record<string, number> = {};
  let dropped = 0,
    kept = 0;
  for (const c of captures) {
    if (c.failed) failed[c.failed] = (failed[c.failed] ?? 0) + 1;
    const e = c.expansion as { variants?: number; dropped?: number } | null;
    dropped += e?.dropped ?? 0;
    kept += e?.variants ?? 0;
  }
  const paid = captures.filter(
    (c) => c.usage && c.usage.calls.rerank.paid + c.usage.calls.expansion.paid > 0,
  );
  const expansionPaid = captures.filter((c) => c.usage?.calls.expansion.paid);
  const rerankPaid = captures.filter((c) => c.usage?.calls.rerank.paid);
  const quantile = (values: (number | null | undefined)[], p: number) =>
    nearestRank(
      values.map((v) => v ?? 0),
      p,
    );
  const billed = captures.reduce((n, c) => n + (c.usage?.spentUsd ?? c.knownCost), 0);
  const models = [...new Set(captures.map((c) => c.expansionModel).filter(Boolean))];
  return {
    searches: captures.length,
    failed,
    expansionDropped: rate(dropped, dropped + kept),
    answeredBy: models,
    billedUsd: Math.round(billed * 1e6) / 1e6,
    timedSearches: paid.length,
    searchP50Ms: quantile(
      paid.map((c) => c.elapsedMs),
      0.5,
    ),
    searchP95Ms: quantile(
      paid.map((c) => c.elapsedMs),
      0.95,
    ),
    expansionP50Ms: quantile(
      expansionPaid.map((c) => c.expansionMs),
      0.5,
    ),
    expansionP95Ms: quantile(
      expansionPaid.map((c) => c.expansionMs),
      0.95,
    ),
    rerankP50Ms: quantile(
      rerankPaid.map((c) => c.rerankMs),
      0.5,
    ),
    rerankP95Ms: quantile(
      rerankPaid.map((c) => c.rerankMs),
      0.95,
    ),
  };
}

type Labelled = { id: string; answerable: boolean; expected?: string[]; evidence?: string[] };

async function readCaptures(path: string): Promise<Capture[]> {
  return (await Bun.file(path).json()).captures;
}
async function jsonl(path: string): Promise<Labelled[]> {
  return (await Bun.file(path).text())
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

/** Answerable questions with nothing displayed, unsupported ones with something. */
async function abstentionSet(
  captures: Capture[],
  labels: Labelled[],
  rule: Rule,
  passageText?: (source: string, start: number, end: number) => Promise<string>,
) {
  const byId = new Map(labels.map((q) => [q.id, q]));
  check(
    captures.length === labels.length && captures.every((c) => byId.has(c.id)),
    'Captures and questions differ',
  );
  const answerable = captures.filter((c) => byId.get(c.id)!.answerable);
  const unsupported = captures.filter((c) => !byId.get(c.id)!.answerable);
  const empty = answerable.filter((c) => !displayed(c, rule).length).map((c) => c.id);
  const nonempty = unsupported.filter((c) => displayed(c, rule).length).map((c) => c.id);
  // Answerable and found, but no displayed passage is from an expected file or
  // holds an evidence snippet.
  const missed: string[] = [];
  const quality: { useful8: number; ndcg8: number }[] = [];
  for (const c of answerable) {
    const shown = displayed(c, rule);
    const q = byId.get(c.id)!;
    const spans = new Map<string, { startLine: number; endLine: number }>(
      c.candidates.map((x) => [x.passageId, x]),
    );
    for (const r of c.results)
      if (r.startLine !== undefined && r.endLine !== undefined)
        spans.set(r.passageId, { startLine: r.startLine, endLine: r.endLine });
    if (q.evidence?.length && passageText) {
      const credited = new Set<string>();
      const gains: number[] = [];
      for (const r of shown.slice(0, 8)) {
        const x = spans.get(r.passageId)!;
        const body = await passageText(r.source, x.startLine, x.endLine);
        const units = q.evidence.filter((snippet) => body.includes(snippet));
        gains.push(units.some((unit) => !credited.has(unit)) ? 3 : 0);
        for (const unit of units) credited.add(unit);
      }
      const dcg = (values: number[]) =>
        values.reduce((sum, gain, i) => sum + gain / Math.log2(i + 2), 0);
      const ideal = dcg(q.evidence.slice(0, 8).map(() => 3));
      quality.push({ useful8: Number(credited.size > 0), ndcg8: dcg(gains) / ideal });
    }
    if (!shown.length) continue;
    if (q.expected?.length) {
      if (!shown.some((r) => q.expected!.some((prefix) => r.source.startsWith(prefix))))
        missed.push(c.id);
    } else if (q.evidence?.length && passageText) {
      let hit = false;
      for (const r of shown) {
        const x = spans.get(r.passageId)!;
        const body = await passageText(r.source, x.startLine, x.endLine);
        if (q.evidence.some((snippet) => body.includes(snippet))) hit = true;
      }
      if (!hit) missed.push(c.id);
    }
  }
  const mean = (values: number[]) =>
    values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
  return {
    ...(quality.length
      ? {
          useful8: mean(quality.map((x) => x.useful8)),
          ndcg8: mean(quality.map((x) => x.ndcg8)),
        }
      : {}),
    answerableEmpty: rate(empty.length, answerable.length),
    unsupportedNonempty: rate(nonempty.length, unsupported.length),
    foundWithoutAnswer: rate(missed.length, answerable.length - empty.length),
    ids: { answerableEmpty: empty, unsupportedNonempty: nonempty, foundWithoutAnswer: missed },
  };
}

async function dogfoodSet(layout: 'notes' | 'notes-flat', captures: Capture[], rule: Rule) {
  const lines = new Map<string, string[]>();
  const text = async (source: string, start: number, end: number) => {
    if (!lines.has(source))
      lines.set(source, (await Bun.file(join(DOGFOOD, layout, source)).text()).split('\n'));
    return lines
      .get(source)!
      .slice(start - 1, end)
      .join('\n');
  };
  return abstentionSet(captures, await jsonl(join(DOGFOOD, 'questions.jsonl')), rule, text);
}

type GInputs = { fresh: string; baseline: string; review: string; reference?: string };
async function gSet(captures: Capture[], rule: Rule, inputs: GInputs) {
  const loaded = await loadFresh(parseFreshConfig(await Bun.file(inputs.fresh).json()));
  const summary = await Bun.file(inputs.baseline).json();
  const stock: FreshObservation[] = summary.observations.filter(
    (o: FreshObservation) => o.system === 'baseline',
  );
  const observe = (set: Capture[], system: 'baseline' | 'proposal'): FreshObservation[] =>
    loaded.questions.map((q) => {
      const c = set.find((x) => x.id === q.id);
      check(Boolean(c), `No capture for ${q.id}`);
      const excerpts: Excerpt[] = displayed(c!, rule).map((r) => {
        const body = loaded.sources.get(`${q.project}/${r.source}`);
        check(body !== undefined, `Unknown source ${r.source}`);
        const { start, end } = r.snippetSpan;
        const text = Array.from(body!).slice(start, end).join('');
        return { source: r.source, text, start, end, mapping: 'exact', misleading: null };
      });
      return {
        question: q.id,
        system,
        kind: 'actual',
        elapsedMs: c!.elapsedMs ?? 0,
        failed: Boolean(c!.failed),
        excerpts,
        charge: null,
      };
    });
  const earlier = object(await Bun.file(inputs.review).json());
  // With `credit`, an excerpt nobody graded credits every label evidence unit
  // it contains, at the unit's grade (as abstention-recall-data.ts does),
  // instead of counting as grade 0.
  type Unit = { id: string; question: string; source: string; start: number; end: number };
  const units = (earlier.units as (Unit & { targetGrade: number; facets: string[] })[]) ?? [];
  const run = (observations: FreshObservation[], credit = false) => {
    const { review, ungraded } = withUngradedAsZero(earlier, observations);
    if (credit)
      for (const row of (review.renderings as Record<string, unknown>[]).slice(
        (earlier.renderings as unknown[]).length,
      )) {
        const held = units.filter(
          (u) =>
            u.question === row.question &&
            u.source === row.source &&
            (row.start as number) <= u.start &&
            (row.end as number) >= u.end,
        );
        if (!held.length) continue;
        const from = Math.min(...held.map((u) => u.start)),
          to = Math.max(...held.map((u) => u.end));
        const text = Array.from(row.text as string)
          .slice(from - (row.start as number), to - (row.start as number))
          .join('');
        row.quote = { text, start: from, end: to };
        row.credits = held.map((u) => ({ unitId: u.id, achievedGrade: u.targetGrade }));
        row.displayGrade = Math.max(...held.map((u) => u.targetGrade));
        row.facets = [...new Set(held.flatMap((u) => u.facets))];
        row.reason = 'Not graded in the earlier review; credited with the label units it contains';
      }
    const bytes = serialize(observations);
    review.hashes = { ...object(earlier.hashes), observations: hash(bytes) };
    const result = computeFresh(
      loaded.freeze,
      loaded.hashes.freeze,
      loaded.questions,
      review,
      {
        releaseFreeze: loaded.hashes.freeze,
        labels: loaded.hashes.labels,
        observations: hash(bytes),
      },
      loaded.sources,
      observations,
      { capUsd: 1, chargedUsd: 0, stopped: false },
      [],
    );
    return { result, ungraded };
  };
  const variant = observe(captures, 'proposal');
  const { result, ungraded } = run([...stock, ...variant]);
  const metric = (id: string) => {
    const evidence = result.checks.find((c) => c.id === id)!.evidence as Record<string, unknown>;
    return evidence;
  };
  const proposal = result.cohorts.proposal.summary.overall as Record<string, unknown>;
  const means = (name: string) =>
    (proposal.metrics as Record<string, { mean: number | null }>)[name]?.mean ?? null;
  const out: Record<string, unknown> = {
    useful8: means('useful8'),
    ndcg8: means('ndcg8'),
    versusStock: {
      useful8:
        (metric('baseline.useful8').paired as { meanDelta: number; interval95: number[] }) ?? null,
      ndcg8:
        (metric('baseline.ndcg8').paired as { meanDelta: number; interval95: number[] }) ?? null,
    },
    identifierUseful8: (metric('identifierUseful8').proposal as { mean: number }).mean,
    unsupportedMisleading: Number(metric('unsupported.misleading').count),
    ...(await abstentionSet(
      captures,
      loaded.questions.map((q) => ({ id: q.id, answerable: q.answerable })),
      rule,
    )),
    ungraded: ungraded.filter((u) => u.system === 'proposal'),
  };
  const credited = run([...stock, ...variant], true).result.cohorts.proposal.summary
    .overall as Record<string, unknown>;
  const creditedMean = (name: string) =>
    (credited.metrics as Record<string, { mean: number | null }>)[name]?.mean ?? null;
  out.unitCredited = { useful8: creditedMean('useful8'), ndcg8: creditedMean('ndcg8') };
  if (inputs.reference) {
    const reference = observe(await readCaptures(inputs.reference), 'baseline');
    const compared = run([...reference, ...variant]).result;
    const paired = compared.comparison;
    // Per-question nDCG@8 changes, so a loss can be traced to its excerpts.
    type Query = { id: string; metrics: Record<string, number | null> };
    const queries = (cohort: 'baseline' | 'proposal') =>
      new Map((compared.cohorts[cohort].summary.queries as Query[]).map((q) => [q.id, q.metrics]));
    const before = queries('baseline'),
      after = queries('proposal');
    const changed: Record<string, number> = {};
    for (const [id, metrics] of after) {
      const delta = (metrics.ndcg8 ?? 0) - (before.get(id)?.ndcg8 ?? 0);
      if (Math.abs(delta) > 1e-9) changed[id] = Math.round(delta * 1e4) / 1e4;
    }
    const creditedPair = run([...reference, ...variant], true).result.comparison;
    out.versusReference = {
      useful8: paired.useful8?.paired,
      ndcg8: paired.ndcg8?.paired,
      ndcg8Changed: changed,
      unitCredited: { useful8: creditedPair.useful8?.paired, ndcg8: creditedPair.ndcg8?.paired },
    };
  }
  return out;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const option = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args.splice(at, 2)[1] : undefined;
  };
  const rulePath = option('--rule');
  const g: Partial<GInputs> = {
    fresh: option('--fresh'),
    baseline: option('--baseline'),
    review: option('--review'),
    reference: option('--g-reference'),
  };
  // --judge-zone SCORE,LIFT narrows or widens the zone; --judge-zone off ignores verdicts.
  const zone = option('--judge-zone');
  const read: Rule = rulePath ? await Bun.file(rulePath).json() : PRODUCT_RULE;
  const rule: Rule =
    zone === undefined
      ? read
      : {
          ...read,
          judgeZone:
            zone === 'off'
              ? null
              : (([minimumScore, minimumLift]) => ({ minimumScore, minimumLift }))(
                  zone.split(',').map(Number) as [number, number],
                ),
        };
  if (!args.length) {
    process.stderr.write('Usage: see the header of variant-report.ts\n');
    process.exit(1);
  }
  const report: Record<string, unknown> = { rule };
  for (const pair of args) {
    const [name, spec] = pair.split('=', 2) as [string, string];
    const [capturesPath, questionsPath] = spec.split('@');
    const captures = await readCaptures(capturesPath!);
    const ops = operations(captures);
    if (name === 'g' || name === 'f') {
      check(
        Boolean(g.fresh && g.baseline && g.review),
        `${name} needs --fresh, --baseline and --review`,
      );
      report[name] = { ...ops, ...(await gSet(captures, rule, g as GInputs)) };
    } else if (name === 'notes' || name === 'notes-flat')
      report[name] = { ...ops, ...(await dogfoodSet(name, captures, rule)) };
    else {
      check(Boolean(questionsPath), `${name} needs CAPTURES.json@QUESTIONS.jsonl`);
      report[name] = {
        ...ops,
        ...(await abstentionSet(captures, await jsonl(questionsPath!), rule)),
      };
    }
  }
  console.log(JSON.stringify(report, null, 1));
}
