import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  PIN_KEYS,
  PIN_PATHS,
  PROFILES,
  type FreshFreeze,
  type ProductPin,
} from '@/scripts/retrieval-eval/fresh-contract';
import {
  GENERATED_PATHS,
  runFresh,
  type FreshDeps,
  type Loaded,
} from '@/scripts/retrieval-eval/fresh-run';
import type { Question } from '@/scripts/retrieval-eval/labels';
import { cleanup, fixture } from '@/test/helpers';

afterEach(cleanup);
const committed = (await Bun.file(
  'docs/evaluation/retrieval-v2-fresh-freeze.json',
).json()) as FreshFreeze;

async function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawn(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(code).toBe(0);
  return stdout.trim();
}

// A stock baseline stand-in that knows nothing about the cache: it sends its
// embeddings to the real provider URL, so only the proxy environment routes them.
const BASELINE = (log: string) => `#!${process.execPath}
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [command, query] = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, command + '\\n');
const inputs = command === 'prepare'
  ? readdirSync('.agent/knowledge', { recursive: true }).map(String).filter((n) => n.endsWith('.md')).sort()
      .map((n) => 'Project: p\\n' + readFileSync(join('.agent/knowledge', n), 'utf8'))
  : [query];
const response = await fetch('https://openrouter.ai/api/v1/embeddings', {
  method: 'POST',
  headers: { Authorization: 'Bearer baseline-key', 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'openai/text-embedding-3-small', input: inputs, encoding_format: 'float' }),
}).catch(() => null);
if (!response?.ok) { console.log('{"error":{"code":"EMBEDDING_FAILED"}}'); process.exit(1); }
await response.json();
if (command === 'prepare') {
  mkdirSync('.agent/memory-index', { recursive: true });
  writeFileSync('.agent/memory-index/snapshot.json', '{}');
  console.log('{"status":"PREPARED"}');
} else console.log('{"results":[]}');
`;
// The baseline checkout's chunker, as the preflight runs it: one input per file.
const BASELINE_CHUNKS = `import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
export function scanSources(root: string, project: string) {
  const dir = join(root, '.agent/knowledge');
  const chunks = readdirSync(dir).filter((n) => n.endsWith('.md')).sort().map((n) => ({
    chunkHash: n, source: '.agent/knowledge/' + n, text: readFileSync(join(dir, n), 'utf8'),
  }));
  return { chunks };
}
export const formattedInput = (project: string, chunk: { text: string }) => 'Project: ' + project + '\\n' + chunk.text;
`;

const FILES: Record<string, string> = {
  'a.md': '# Alpha\n\nPrepare explicitly.\n',
  'b.md': '# Beta\n\nSearch reads the index only.\n',
};

async function harness(options: { files?: Record<string, string>; capUsd?: number } = {}) {
  const files = options.files ?? FILES;
  const base = fixture();
  const repo = join(base, 'repo'),
    bin = join(base, 'bin'),
    source = join(base, 'baseline-source');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(bin);
  mkdirSync(join(source, 'src'), { recursive: true });
  await Bun.write(join(repo, 'src/a.ts'), 'export const a = 1;\n');
  await Bun.write(join(repo, 'package.json'), '{}\n');
  await Bun.write(join(repo, 'bun.lock'), '{}\n');
  for (const key of PIN_KEYS.slice(3)) await Bun.write(join(repo, PIN_PATHS[key]), `// ${key}\n`);
  await Bun.write(join(repo, '.gitignore'), 'dist/\n/assets/\n');
  for (const path of GENERATED_PATHS) await Bun.write(join(repo, path), path);
  await git(repo, 'init', '-q');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-qm', 'product');
  const ids = (
    await git(repo, 'rev-parse', ...PIN_KEYS.map((key) => `HEAD:${PIN_PATHS[key]}`))
  ).split('\n');
  await Bun.write(join(source, 'tsconfig.json'), '{"compilerOptions":{"paths":{"@/*":["./*"]}}}');
  await Bun.write(join(source, 'src/chunks.ts'), BASELINE_CHUNKS);
  const baseline = join(bin, 'baseline.mjs');
  await Bun.write(baseline, BASELINE(join(base, 'baseline.log')));
  const bun = join(bin, 'bun');
  await Bun.write(
    bun,
    `#!/bin/sh
if [ "$1" = --version ]; then echo 0.0.0-fake; exit 0; fi
if [ "$1" = install ]; then printf 'bun install\\n'; exit 0; fi
echo "$3" >> ${base}/observer.log
echo '{"status":"FAIL","requests":[]}'
`,
  );
  chmodSync(baseline, 0o755);
  chmodSync(bun, 0o755);
  const freeze = structuredClone(committed);
  freeze.systems.proposal.build = Object.fromEntries(
    PIN_KEYS.map((key, i) => [key, ids[i]!]),
  ) as ProductPin;
  freeze.spending.capUsd = options.capUsd ?? 3;
  const sources = new Map<string, string>();
  for (const [name, text] of Object.entries(files)) {
    sources.set(`p/.agent/knowledge/${name}`, text);
    await Bun.write(join(base, 'p/.agent/knowledge', name), text);
  }
  const questions: Question[] = ['q01', 'q02', 'q03'].map((id) => ({
    id,
    project: 'p',
    question: `Question ${id}?`,
    family: `fresh-${id}`,
    slice: 'paraphrase',
    secondary: [],
    split: 'held-out',
    answerable: true,
    facets: ['facet-1'],
    reason: 'Synthetic',
    evidence: [],
  }));
  const zero = '0'.repeat(64);
  const cache = join(base, 'cache');
  const loaded = (storage: string): Loaded => ({
    profile: PROFILES['retrieval-v2-fresh'],
    config: {
      repository: repo,
      freeze: 'freeze.json',
      freezeSha256: zero,
      corpusRoot: base,
      storage: join(base, storage),
      baselineExecutable: baseline,
      baselineExecutableSha256: zero,
      bun,
      cache,
      baselineSource: source,
    },
    freeze,
    questions,
    sources,
    projects: [{ id: 'p', bytes: [...sources.values()].join('').length }],
    hashes: { freeze: zero, labels: zero, corpus: zero },
  });
  /** Every paid input the provider received, per request. */
  const paid: string[][] = [];
  /** What the fake provider has billed the key so far. */
  let billed = 0;
  const requests: string[] = [];
  const prices = freeze.spending.prices;
  const listed: Record<string, { prompt: number; completion: number }> = {
    ...Object.fromEntries(
      Object.entries({ ...prices.embedding, ...prices.rerank }).map(([m, p]) => [
        m,
        { prompt: p, completion: 0 },
      ]),
    ),
    ...prices.chat,
  };
  const deps: FreshDeps = {
    credential: () => 'test-key',
    request: Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        requests.push(String(url));
        if (String(url) === 'https://openrouter.ai/api/v1/key')
          return Response.json({ data: { usage: billed, usage_daily: billed } });
        const model = /models\/(.+)\/endpoints$/.exec(String(url))?.[1];
        if (model)
          return Response.json({
            data: {
              endpoints: [
                {
                  pricing: {
                    prompt: String(listed[model]!.prompt),
                    completion: String(listed[model]!.completion),
                  },
                },
              ],
            },
          });
        const body = JSON.parse(String(init?.body));
        const input = body.input as string[];
        paid.push(input);
        if (input.some((text) => text.includes('POISON')))
          return Response.json({ error: { message: 'invalid input' } }, { status: 400 });
        billed += 1e-6 * input.length;
        const dimensions = body.model === 'qwen/qwen3-embedding-8b' ? 4096 : 3;
        return Response.json({
          data: input.map((_, index) => ({
            index,
            embedding: Array.from({ length: dimensions }, (_, i) => (i + index + 1) / 100),
          })),
          usage: { cost: 1e-6 * input.length },
        });
      },
      { preconnect: () => {} },
    ),
  };
  const lines = async (name: string) => {
    const path = join(base, name);
    return (await Bun.file(path).exists()) ? (await Bun.file(path).text()).trim().split('\n') : [];
  };
  return {
    base,
    loaded,
    deps,
    paid,
    requests,
    baselineLog: () => lines('baseline.log'),
    summary: async (path: string) =>
      (await Bun.file(path).json()) as {
        setup: {
          system: string;
          attempt: number;
          outcome: string;
          charge: { knownUsd: number; boundedUsd: number };
          skippedDocuments?: { source: string; reason: string }[];
        }[];
        spending: { chargedUsd: number };
        preflight: { skippedDocuments: { source: string; system: string; reason: string }[] };
        costs: {
          spentUsd: number;
          byCallType: Record<string, { cached: number; paid: number; requests: number }>;
          bySystemPhase: Record<string, { spentUsd: number }>;
        };
      },
  };
}
const quiet = () => {};

// The eval's TLS-intercepting proxy hands its test CA to the child via
// NODE_EXTRA_CA_CERTS; macOS release runners reject that CA. The eval runs on Linux.
const proxyTest = test.skipIf(process.platform === 'darwin');

proxyTest(
  'a second run in fresh storage pays for nothing the first one paid for',
  async () => {
    const h = await harness();
    const first = await runFresh(h.loaded('run-1'), quiet, h.deps);
    // Baseline prepare and three searches, proposal prepare.
    expect(h.paid.flat()).toHaveLength(2 + 3 + 2);
    const before = await h.summary(first.path);
    expect(before.costs.byCallType.embedding).toMatchObject({ cached: 0, paid: 7, requests: 5 });
    expect(before.costs.bySystemPhase['baseline/search']!.spentUsd).toBe(0.000003);
    // The baseline is charged its billed usage, not its reservations.
    expect(before.setup[0]!.charge).toEqual(
      expect.objectContaining({ knownUsd: 2e-6, boundedUsd: 0 }),
    );
    const second = await runFresh(h.loaded('run-2'), quiet, h.deps);
    expect(h.paid.flat()).toHaveLength(7);
    const after = await h.summary(second.path);
    expect(after.costs.spentUsd).toBe(0);
    expect(after.costs.byCallType.embedding).toMatchObject({ cached: 7, paid: 0, requests: 0 });
    expect(after.spending.chargedUsd).toBe(0);
    // Each invocation records the key's billed delta next to what responses reported.
    const billing = await Promise.all(
      ['run-1', 'run-2'].map(async (run) => {
        const directory = join(h.base, run, 'billing');
        const [name] = readdirSync(directory);
        return (await Bun.file(join(directory, name!)).json()) as {
          keyDeltaUsd: number;
          reportedUsd: number;
        };
      }),
    );
    expect(billing.map((row) => [row.keyDeltaUsd, row.reportedUsd])).toEqual([
      [0.000007, before.costs.spentUsd],
      [0, 0],
    ]);
    // The stock baseline really ran again; the cache answered it.
    expect(await h.baselineLog()).toEqual(
      [...Array(2)].flatMap(() => ['prepare', 'search', 'search', 'search']),
    );
  },
  60_000,
);

proxyTest(
  'a run aborted mid-evaluation resumes in fresh storage without repeating a paid call',
  async () => {
    const h = await harness();
    const crash = (line: string) => {
      if (line.startsWith('baseline-q02')) throw new Error('crash');
    };
    await expect(runFresh(h.loaded('run-1'), crash, h.deps)).rejects.toThrow('crash');
    const paidBefore = h.paid.flat();
    expect(paidBefore).toContain('Question q02?');
    expect(paidBefore).not.toContain('Question q03?');
    await runFresh(h.loaded('run-2'), quiet, h.deps);
    const all = h.paid.flat();
    // Every input was paid for exactly once across both runs.
    expect(all.toSorted()).toEqual([...new Set(all)].toSorted());
    expect(all.slice(paidBefore.length)).toEqual(['Question q03?']);
  },
  60_000,
);

test('a preflight estimate over the cap stops the run with no network call at all', async () => {
  const h = await harness({ capUsd: 1e-9 });
  await expect(runFresh(h.loaded('run-1'), quiet, h.deps)).rejects.toThrow(
    /Preflight estimate \$\d+\.\d+ exceeds the \$1e-9 cap; nothing was spent/,
  );
  expect(h.requests).toEqual([]);
  expect(await h.baselineLog()).toEqual([]);
  expect(existsSync(join(h.base, 'run-1', 'setup'))).toBe(false);
}, 60_000);

proxyTest(
  'a document too large to embed is skipped for both systems before anything is sent',
  async () => {
    const big = '# Big\n\n' + 'word '.repeat(9000);
    const h = await harness({ files: { ...FILES, 'big.md': big } });
    const result = await runFresh(h.loaded('run-1'), quiet, h.deps);
    const summary = await h.summary(result.path);
    expect(summary.preflight.skippedDocuments).toEqual([
      expect.objectContaining({
        source: '.agent/knowledge/big.md',
        system: 'baseline',
        reason: 'input_too_large',
      }),
    ]);
    expect(h.paid.flat().some((input) => input.includes('word word'))).toBe(false);
    for (const system of ['baseline', 'proposal'])
      expect(existsSync(join(h.base, 'run-1/roots', system, 'p/.agent/knowledge/big.md'))).toBe(
        false,
      );
  },
  60_000,
);

proxyTest(
  'a document the provider rejects mid-run is skipped, and the retry repays nothing',
  async () => {
    const h = await harness({ files: { ...FILES, 'poison.md': '# Poison\n\nPOISON text.\n' } });
    const result = await runFresh(h.loaded('run-1'), quiet, h.deps);
    const summary = await h.summary(result.path);
    expect(summary.setup.map((r) => `${r.system}-${r.attempt}:${r.outcome}`)).toEqual([
      'baseline-1:failed',
      'baseline-2:prepared',
      'proposal-1:prepared',
    ]);
    expect(summary.setup[0]!.skippedDocuments).toEqual([
      expect.objectContaining({
        source: '.agent/knowledge/poison.md',
        reason: 'provider_rejected',
      }),
    ]);
    expect(existsSync(join(h.base, 'run-1/roots/proposal/p/.agent/knowledge/poison.md'))).toBe(
      false,
    );
    // Rejected requests are not billed; every billed input was billed once.
    const billed = h.paid.filter((request) => !request.some((input) => input.includes('POISON')));
    expect(billed.flat().toSorted()).toEqual([...new Set(billed.flat())].toSorted());
    expect(billed.flat().filter((input) => input.startsWith('Project: p\n'))).toHaveLength(2);
  },
  60_000,
);
