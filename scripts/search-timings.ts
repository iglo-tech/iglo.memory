// Live end-to-end search timing on prepared repositories: what a user waits
// for, by stage. Each arm is a compiled CLI and a prepared root; for each
// question every arm runs once, in alternating order, so the arms share
// network conditions. Real provider calls (about $0.0005 per search, more when
// the answer judge runs); the paid-call cache is off so that every search pays.
//
// Usage:
//   bun scripts/search-timings.ts QUESTIONS NAME=BINARY@ROOT... [--cold] [--limit N]
// QUESTIONS is a .jsonl file of {query} lines. With --cold, the page cache of
// each arm's index and binary is dropped (fsync + POSIX_FADV_DONTNEED, needs
// python3) before its run. Prints one JSON line per search, then a summary per
// arm: p50/p95 end to end, the median of each stage (IGLO_MEMORY_TIMINGS) and
// the billed cost reported by the responses.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const cold = args.includes('--cold');
const limitAt = args.indexOf('--limit');
const limit = limitAt >= 0 ? Number(args[limitAt + 1]) : Infinity;
const positional = args.filter(
  (arg, index) => !arg.startsWith('--') && (limitAt < 0 || index !== limitAt + 1),
);
const [questionsPath, ...armSpecs] = positional;
if (!questionsPath || !armSpecs.length) {
  console.error('Usage: bun scripts/search-timings.ts QUESTIONS NAME=BINARY@ROOT... [--cold]');
  process.exit(2);
}
const arms = armSpecs.map((spec) => {
  const match = /^([^=]+)=(.+)@(.+)$/.exec(spec);
  if (!match) throw new Error(`Bad arm: ${spec}`);
  return { name: match[1]!, binary: resolve(match[2]!), root: resolve(match[3]!) };
});
const queries = readFileSync(questionsPath, 'utf8')
  .split('\n')
  .filter((line) => line.trim())
  .map((line) => (JSON.parse(line) as { query: string }).query)
  .slice(0, limit);

const EVICT = [
  'import os,sys',
  'def drop(p):',
  ' fd=os.open(p,os.O_RDONLY);os.fsync(fd);os.posix_fadvise(fd,0,0,os.POSIX_FADV_DONTNEED);os.close(fd)',
  'for t in sys.argv[1:]:',
  ' if os.path.isfile(t): drop(t); continue',
  ' for r,ds,fs in os.walk(t):',
  '  for f in fs: drop(os.path.join(r,f))',
].join('\n');
function evict(paths: string[]) {
  const result = Bun.spawnSync(['python3', '-c', EVICT, ...paths]);
  if (result.exitCode !== 0) throw new Error('Cache eviction failed');
}

type Row = {
  arm: string;
  query: number;
  ms: number;
  stages: Record<string, number>;
  usd: number;
  found: boolean | null;
  judge: string | null;
  error: string | null;
  peakRssMb: number;
};
const rows: Row[] = [];
for (const [index, query] of queries.entries()) {
  const order = index % 2 ? arms.toReversed() : arms;
  for (const arm of order) {
    if (cold) evict([join(arm.root, '.agent/memory-vectors'), arm.binary]);
    const started = performance.now();
    const child = Bun.spawnSync([arm.binary, 'search', query], {
      cwd: arm.root,
      env: { ...process.env, IGLO_MEMORY_CACHE: 'off', IGLO_MEMORY_TIMINGS: '1' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const ms = performance.now() - started;
    const output = JSON.parse(child.stdout.toString()) as {
      found?: boolean;
      judge?: { status: string };
      cost?: { spentUsd: number };
      error?: { code: string };
    };
    const report = JSON.parse(child.stderr.toString().trim().split('\n').at(-1)!) as {
      timings: { stage: string; ms: number }[];
    };
    const stages: Record<string, number> = {};
    for (const { stage, ms: value } of report.timings) stages[stage] = (stages[stage] ?? 0) + value;
    const row: Row = {
      arm: arm.name,
      query: index,
      ms: Math.round(ms),
      stages,
      usd: output.cost?.spentUsd ?? 0,
      found: output.found ?? null,
      judge: output.judge?.status ?? null,
      error: output.error?.code ?? null,
      peakRssMb: Math.round(Number(child.resourceUsage.maxRSS) / 1024 / 1024),
    };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
}
const quantile = (values: number[], q: number) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! : 0;
};
for (const arm of arms) {
  const own = rows.filter((row) => row.arm === arm.name);
  const names = [...new Set(own.flatMap((row) => Object.keys(row.stages)))];
  console.log(
    JSON.stringify({
      arm: arm.name,
      mode: cold ? 'cold' : 'warm',
      searches: own.length,
      errors: own.filter((row) => row.error).length,
      judged: own.filter((row) => row.judge && row.judge !== 'not_run').length,
      p50Ms: quantile(
        own.map((row) => row.ms),
        0.5,
      ),
      p95Ms: quantile(
        own.map((row) => row.ms),
        0.95,
      ),
      peakRssMb: Math.max(...own.map((row) => row.peakRssMb)),
      billedUsd: Math.round(own.reduce((sum, row) => sum + row.usd, 0) * 1e9) / 1e9,
      stageMedianMs: Object.fromEntries(
        names.map((name) => [
          name,
          Math.round(
            quantile(
              own.map((row) => row.stages[name] ?? 0),
              0.5,
            ) * 10,
          ) / 10,
        ]),
      ),
    }),
  );
}
