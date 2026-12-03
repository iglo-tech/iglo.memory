/**
 * Rescores a new run's observations with an existing reviewed sidecar.
 *
 * The sidecar grades excerpts by (question, source, text, start, end). A new
 * run can show an excerpt nobody graded; this rescore counts each such excerpt
 * as grade 0 (not useful, not misleading) and lists it, so the gates are
 * recomputed conservatively against the earlier review instead of waiting for
 * a new one. It writes nothing; it prints the decision, every check status and
 * the list of excerpts it graded 0.
 *
 * Usage: bun scripts/retrieval-eval/rescore.ts CONFIG.json SUMMARY.json REVIEW.json
 */
import { check, hash, object, serialize } from '@/scripts/retrieval-eval/corpus';
import {
  loadFresh,
  parseFreshConfig,
  type SetupEvidence,
} from '@/scripts/retrieval-eval/fresh-run';
import { computeFresh, type FreshObservation } from '@/scripts/retrieval-eval/fresh-score';

export type Ungraded = {
  system: string;
  question: string;
  rank: number;
  source: string;
  start: number;
  end: number;
  text: string;
};

const key = (question: string, source: string, text: string, start: number, end: number) =>
  serialize([question, source, text, start, end]);

/** The sidecar with every ungraded top-eight excerpt added at grade 0, and the list. */
export function withUngradedAsZero(review: unknown, observations: FreshObservation[]) {
  const root = structuredClone(object(review));
  const renderings = root.renderings as Record<string, unknown>[];
  const graded = new Set(
    renderings.map((row) =>
      key(
        String(row.question),
        String(row.source),
        String(row.text),
        Number(row.start),
        Number(row.end),
      ),
    ),
  );
  const ungraded: Ungraded[] = [];
  const unmapped: { system: string; question: string; rank: number; source: string }[] = [];
  for (const row of observations) {
    if (row.failed) continue;
    row.excerpts.slice(0, 8).forEach((excerpt, rank) => {
      if (excerpt.start === null || excerpt.end === null) {
        unmapped.push({
          system: row.system,
          question: row.question,
          rank: rank + 1,
          source: excerpt.source,
        });
        return;
      }
      const id = key(row.question, excerpt.source, excerpt.text, excerpt.start, excerpt.end);
      if (graded.has(id)) return;
      graded.add(id);
      ungraded.push({
        system: row.system,
        question: row.question,
        rank: rank + 1,
        source: excerpt.source,
        start: excerpt.start,
        end: excerpt.end,
        text: excerpt.text,
      });
      renderings.push({
        question: row.question,
        source: excerpt.source,
        text: excerpt.text,
        start: excerpt.start,
        end: excerpt.end,
        displayGrade: 0,
        facets: [],
        misleading: false,
        quote: null,
        credits: [],
        reason: 'Not graded in the earlier review; counted as grade 0 by the rescore',
      });
    });
  }
  return { review: root, ungraded, unmapped };
}

export async function rescore(configPath: string, summaryPath: string, reviewPath: string) {
  const loaded = await loadFresh(parseFreshConfig(await Bun.file(configPath).json()));
  const summaryBytes = await Bun.file(summaryPath).bytes();
  const summary = JSON.parse(new TextDecoder().decode(summaryBytes));
  const earlier = object(await Bun.file(reviewPath).json());
  const { review, ungraded, unmapped } = withUngradedAsZero(earlier, summary.observations);
  check(unmapped.length === 0, `Excerpts without an exact source span: ${serialize(unmapped)}`);
  // The earlier sidecar is bound to the earlier observations; rebind it to these.
  review.hashes = { ...object(earlier.hashes), observations: hash(summaryBytes) };
  const result = computeFresh(
    loaded.freeze,
    loaded.hashes.freeze,
    loaded.questions,
    review,
    {
      releaseFreeze: loaded.hashes.freeze,
      labels: loaded.hashes.labels,
      observations: hash(summaryBytes),
    },
    loaded.sources,
    summary.observations,
    summary.spending,
    (summary.setup as SetupEvidence[]).map((row) => row.charge),
  );
  return {
    decision: result.decision,
    checks: Object.fromEntries(
      (result.checks as { id: string; status: string }[]).map((c) => [c.id, c.status]),
    ),
    ungradedCount: ungraded.length,
    ungraded,
    result,
  };
}

if (import.meta.main) {
  const [config, summary, review] = Bun.argv.slice(2);
  try {
    check(Boolean(config && summary && review), 'Usage: rescore.ts CONFIG SUMMARY REVIEW');
    const { result, ...report } = await rescore(config!, summary!, review!);
    console.log(serialize({ ...report, checks: result.checks }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Rescore failed');
    process.exitCode = 1;
  }
}
