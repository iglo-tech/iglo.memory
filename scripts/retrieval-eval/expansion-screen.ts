/**
 * Screens candidate expansion models on the production request (prompt, strict
 * schema, parameters) before any full evaluation. Paid: one expansion call per
 * model, effort and question, through the paid-call cache, so a later full
 * evaluation of a finalist reuses every screened call.
 *
 * Usage:
 *   bun scripts/retrieval-eval/expansion-screen.ts OUT.json QUESTIONS.jsonl MODEL[@EFFORT]... \
 *     [--concurrency N]
 *
 * QUESTIONS lines are `{ id, query }`. EFFORT is the reasoning effort sent
 * (default: the product's). Each call records its time, billed `usage.cost`,
 * the model that answered, the raw message content and one outcome:
 * - `ok`: the product parser accepts it (`dropped` counts strings it rejected);
 * - `maxItems`: valid JSON in the schema's shape, but an array is longer than
 *   its cap (`clippedDropped` is what clipping to the cap would then drop);
 * - `schema`: content is not the schema's JSON object;
 * - `envelope`: the response envelope fails the parser (finish reason, refusal,
 *   answering model);
 * - `http` or `transport`: no usable response.
 * Completed rows already in OUT are kept and skipped.
 */
import { requireCredential } from '@/src/credentials';
import { BASE_URL } from '@/src/embedding';
import { EXPANSION_EFFORT } from '@/src/config';
import { expansionRequest, parseExpansion } from '@/src/expansion';
import { record } from '@/src/files';
import { cacheDirectory, costOf, PaidCache } from '@/src/paid-cache';

export type ScreenRow = {
  model: string;
  effort: string;
  id: string;
  query: string;
  ms: number;
  cached: boolean;
  costUsd: number | null;
  answeredBy: string | null;
  content: string | null;
  outcome: 'ok' | 'maxItems' | 'schema' | 'envelope' | 'http' | 'transport';
  detail: string | null;
  dropped: number | null;
  kept: number | null;
  clippedDropped: number | null;
  expansion: { lex: string[]; vec: string[]; hyde: string[] } | null;
};

const CAPS = { lex: 2, vec: 2, hyde: 1 } as const;

/** Classify one response body the way the product parser sees it. */
export function classify(body: unknown, query: string, model: string) {
  const choice = record(body) && Array.isArray(body.choices) ? body.choices[0] : undefined;
  const message = record(choice) && record(choice.message) ? choice.message : undefined;
  const content = typeof message?.content === 'string' ? message.content : null;
  const answeredBy = record(body) && typeof body.model === 'string' ? body.model : null;
  const base = { content, answeredBy, dropped: null, kept: null, clippedDropped: null };
  try {
    const parsed = parseExpansion(body, query, model);
    const { dropped, ...expansion } = parsed;
    const kept = expansion.lex.length + expansion.vec.length + expansion.hyde.length;
    return { ...base, outcome: 'ok' as const, detail: null, dropped, kept, expansion };
  } catch {
    // Find out which part of the contract failed.
  }
  if (!record(choice) || choice.finish_reason !== 'stop' || content === null)
    return {
      ...base,
      outcome: 'envelope' as const,
      detail: `finish_reason ${record(choice) ? String(choice.finish_reason) : 'missing'}`,
      expansion: null,
    };
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return { ...base, outcome: 'schema' as const, detail: 'not JSON', expansion: null };
  }
  const shaped =
    record(value) &&
    Object.keys(value).length === 3 &&
    (['lex', 'vec', 'hyde'] as const).every(
      (key) => Array.isArray(value[key]) && value[key].every((item) => typeof item === 'string'),
    );
  if (!shaped) return { ...base, outcome: 'schema' as const, detail: 'shape', expansion: null };
  const object = value as Record<'lex' | 'vec' | 'hyde', string[]>;
  const over = (['lex', 'vec', 'hyde'] as const).filter((key) => object[key].length > CAPS[key]);
  if (over.length) {
    const clipped = Object.fromEntries(
      (['lex', 'vec', 'hyde'] as const).map((key) => [key, object[key].slice(0, CAPS[key])]),
    );
    const replay = structuredClone(body) as { choices: { message: { content: string } }[] };
    replay.choices[0]!.message.content = JSON.stringify(clipped);
    try {
      const parsed = parseExpansion(replay, query, model);
      const { dropped, ...expansion } = parsed;
      return {
        ...base,
        outcome: 'maxItems' as const,
        detail: over.map((key) => `${key} ${object[key].length}`).join(', '),
        clippedDropped: dropped,
        expansion,
      };
    } catch {
      return { ...base, outcome: 'envelope' as const, detail: 'after clipping', expansion: null };
    }
  }
  return {
    ...base,
    outcome: 'envelope' as const,
    detail: `answered by ${answeredBy}`,
    expansion: null,
  };
}

async function screenOne(
  model: string,
  effort: string,
  question: { id: string; query: string },
  key: string,
  request: typeof fetch,
  cache: PaidCache,
): Promise<ScreenRow> {
  const payload = expansionRequest(question.query, model, effort);
  const url = `${BASE_URL}/chat/completions`;
  const cached = cache.lookup(url, payload) !== undefined;
  const started = performance.now();
  const base = { model, effort, id: question.id, query: question.query };
  let response: Response;
  try {
    response = await request(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    return {
      ...base,
      ms: performance.now() - started,
      cached,
      costUsd: null,
      answeredBy: null,
      content: null,
      outcome: 'transport',
      detail: error instanceof Error ? error.name : 'error',
      dropped: null,
      kept: null,
      clippedDropped: null,
      expansion: null,
    };
  }
  const text = await response.text();
  const ms = performance.now() - started;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!response.ok)
    return {
      ...base,
      ms,
      cached,
      costUsd: costOf(body),
      answeredBy: null,
      content: null,
      outcome: 'http',
      detail: `${response.status} ${text.slice(0, 300)}`,
      dropped: null,
      kept: null,
      clippedDropped: null,
      expansion: null,
    };
  return { ...base, ms, cached, costUsd: costOf(body), ...classify(body, question.query, model) };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const at = args.indexOf('--concurrency');
  const concurrency = at >= 0 ? Number(args.splice(at, 2)[1]) : 4;
  const [out, questionsPath, ...variants] = args;
  if (!out || !questionsPath || !variants.length) {
    process.stderr.write('Usage: see the header of expansion-screen.ts\n');
    process.exit(1);
  }
  const questions: { id: string; query: string }[] = (await Bun.file(questionsPath).text())
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  const file = Bun.file(out);
  const rows: ScreenRow[] = (await file.exists()) ? (await file.json()).rows : [];
  const done = new Set(
    rows
      .filter((r) => r.outcome !== 'transport' && r.outcome !== 'http')
      .map((r) => `${r.model}@${r.effort}/${r.id}`),
  );
  const cache = new PaidCache(cacheDirectory());
  const request = cache.fetch(fetch);
  const key = requireCredential();
  const work = variants.flatMap((variant) => {
    const [model, effort = EXPANSION_EFFORT] = variant.split('@') as [string, string?];
    return questions
      .filter((q) => !done.has(`${model}@${effort}/${q.id}`))
      .map((q) => ({ model, effort, q }));
  });
  let next = 0;
  let billed = 0;
  const save = () =>
    Bun.write(
      out,
      JSON.stringify({
        version: 1,
        rows: rows.sort((a, b) =>
          `${a.model}@${a.effort}/${a.id}`.localeCompare(`${b.model}@${b.effort}/${b.id}`),
        ),
      }) + '\n',
    );
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < work.length) {
        const { model, effort, q } = work[next++]!;
        const row = await screenOne(model, effort, q, key, request, cache);
        billed += row.cached ? 0 : (row.costUsd ?? 0);
        const index = rows.findIndex(
          (r) => r.model === model && r.effort === effort && r.id === q.id,
        );
        if (index >= 0) rows[index] = row;
        else rows.push(row);
        await save();
        process.stderr.write(
          `${model}@${effort} ${q.id} ${row.outcome} ${Math.round(row.ms)} ms $${(row.costUsd ?? 0).toFixed(6)} total $${billed.toFixed(6)}\n`,
        );
      }
    }),
  );
  await save();
  process.stderr.write(`Billed this run: $${billed.toFixed(6)}\n`);
}
