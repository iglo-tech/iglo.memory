/**
 * The provider's own account of what the configured key has spent.
 *
 * `GET /api/v1/key` reports the key's cumulative billed usage. Reading it
 * before and after a run gives the run's real bill, including calls no
 * response reported (aborted, hedged or timed-out requests), and anything else
 * that used the key meanwhile. Only the usage numbers are kept: never the key,
 * its label or its hash.
 */
import { check, object } from '@/scripts/retrieval-eval/corpus';
import { requireCredential } from '@/src/credentials';

export type KeyUsage = {
  at: string;
  usageUsd: number;
  usageDailyUsd: number | null;
};

const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export async function readKeyUsage(
  request: typeof fetch = fetch,
  credential: () => string = requireCredential,
): Promise<KeyUsage> {
  const response = await request('https://openrouter.ai/api/v1/key', {
    headers: { Authorization: `Bearer ${credential()}` },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  check(response.ok, `Reading key usage failed with HTTP ${response.status}`);
  const data = object(object(await response.json()).data);
  const usage = number(data.usage);
  check(usage !== null, 'Key usage is missing from the provider response');
  return { at: new Date().toISOString(), usageUsd: usage, usageDailyUsd: number(data.usage_daily) };
}

/** The billed delta between two readings, rounded to the provider's precision. */
export const keyDelta = (before: KeyUsage, after: KeyUsage) =>
  Math.round((after.usageUsd - before.usageUsd) * 1e9) / 1e9;

/** The provider's billed total for one generation id, or null when it has none. */
export async function generationCost(
  id: string,
  request: typeof fetch = fetch,
  credential: () => string = requireCredential,
): Promise<number | null> {
  const url = `https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(id)}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await request(url, {
      headers: { Authorization: `Bearer ${credential()}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404 || response.status === 429) {
      await response.body?.cancel();
      await Bun.sleep(1000 * 2 ** attempt);
      continue;
    }
    check(response.ok, `Reading generation ${id} failed with HTTP ${response.status}`);
    return number(object(object(await response.json()).data).total_cost);
  }
  return null;
}

if (import.meta.main) {
  try {
    const [command, path] = Bun.argv.slice(2);
    if (command === 'generations') {
      // A JSON list of generation ids in, `{ id: billedUsd | null }` out.
      const ids = (await Bun.file(path!).json()) as string[];
      const costs: Record<string, number | null> = {};
      for (const id of ids) costs[id] = await generationCost(id);
      console.log(JSON.stringify(costs));
    } else console.log(JSON.stringify(await readKeyUsage()));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Reading key usage failed');
    process.exitCode = 1;
  }
}
