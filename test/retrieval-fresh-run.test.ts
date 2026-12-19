import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readdirSync, renameSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hash } from '@/scripts/retrieval-eval/corpus';
import {
  PIN_KEYS,
  PIN_PATHS,
  PROFILES,
  type FreshFreeze,
  type ProductPin,
} from '@/scripts/retrieval-eval/fresh-contract';
import {
  GENERATED_PATHS,
  pinProduct,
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
const lines = async (path: string) =>
  (await Bun.file(path).exists()) ? (await Bun.file(path).text()).trim().split('\n') : [];

/**
 * A committed product checkout, a fake baseline executable, a fake observer
 * "bun" whose every search reports a known bill of `searchUsd`, and injected
 * price and embedding transports. Nothing leaves the process.
 */
async function harness(options: { capUsd?: number; prepareFailures?: number } = {}) {
  const base = fixture();
  const repo = join(base, 'repo'),
    storage = join(base, 'storage'),
    bin = join(base, 'bin');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(bin);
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
  await Bun.write(join(base, 'failures'), String(options.prepareFailures ?? 0));
  const baseline = join(bin, 'baseline');
  await Bun.write(
    baseline,
    `#!/bin/sh
echo "$1" >> ${base}/baseline.log
if [ "$1" = prepare ]; then
  n=$(cat ${base}/failures)
  if [ "$n" -gt 0 ]; then echo $((n - 1)) > ${base}/failures; echo '{"error":{"code":"EMBEDDING_FAILED"}}'; exit 1; fi
  mkdir -p .agent/memory-index && echo '{}' > .agent/memory-index/snapshot.json
  echo '{"status":"PREPARED"}'; exit 0
fi
echo '{"results":[]}'
`,
  );
  const bun = join(bin, 'bun');
  await Bun.write(
    bun,
    `#!/bin/sh
if [ "$1" = --version ]; then echo 0.0.0-fake; exit 0; fi
if [ "$1" = install ]; then printf 'bun install\\n\\n fixture@1.0.0\\n\\n[%sms] done\\n' $$; exit 0; fi
echo "$3" >> ${base}/observer.log
if [ -f ${base}/mutate ]; then echo '// changed' >> ${repo}/src/a.ts; fi
echo '{"status":"FAIL","requests":[{"endpoint":"https://openrouter.ai/api/v1/embeddings","payload":{"model":"qwen/qwen3-embedding-8b","input":["q"]},"outcome":"RESPONSE","status":200,"cost":0.3}]}'
`,
  );
  chmodSync(baseline, 0o755);
  chmodSync(bun, 0o755);
  const freeze = structuredClone(committed);
  freeze.systems.proposal.build = Object.fromEntries(
    PIN_KEYS.map((key, i) => [key, ids[i]!]),
  ) as ProductPin;
  freeze.spending.capUsd = options.capUsd ?? 3;
  const text = '# Fixture\nPrepare explicitly.\n';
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
  const loaded: Loaded = {
    profile: PROFILES['retrieval-v2-fresh'],
    config: {
      repository: repo,
      freeze: 'freeze.json',
      freezeSha256: zero,
      corpusRoot: base,
      storage,
      baselineExecutable: baseline,
      baselineExecutableSha256: zero,
      bun,
    },
    freeze,
    questions,
    sources: new Map([['p/.agent/knowledge/a.md', text]]),
    projects: [{ id: 'p', bytes: text.length }],
    hashes: { freeze: zero, labels: zero, corpus: zero },
  };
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
        if (String(url) === 'https://openrouter.ai/api/v1/key')
          return Response.json({ data: { usage: 0.5, usage_daily: 0.25 } });
        requests.push(String(url));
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
        const input = JSON.parse(String(init?.body)).input as string[];
        return Response.json({
          data: input.map((_, index) => ({ index, embedding: Array(4096).fill(0.01) })),
          usage: { cost: 1e-6 },
        });
      },
      { preconnect: () => {} },
    ),
  };
  return {
    loaded,
    deps,
    requests,
    repo,
    storage,
    baselineLog: () => lines(join(base, 'baseline.log')),
    observerLog: () => lines(join(base, 'observer.log')),
    summary: async (path: string) =>
      (await Bun.file(path).json()) as {
        identity: string;
        setup: { attempt: number; outcome: string; system: string }[];
        spending: { chargedUsd: number; stopped: boolean };
        observations: { question: string; system: string; kind: string }[];
      },
  };
}
const kinds = (rows: { question: string; system: string; kind: string }[]) =>
  rows.map((r) => `${r.system}-${r.question}:${r.kind}`);

test('a crashed run resumes without repeating any unit, interrupted ones included', async () => {
  const h = await harness();
  // The runner dies right after the first proposal search is published.
  const crash = (line: string) => {
    if (line.startsWith('proposal-q01')) throw new Error('crash');
  };
  await expect(runFresh(h.loaded, crash, h.deps)).rejects.toThrow('crash');
  const [identity] = readdirSync(join(h.storage, 'observations'));
  // A claim without a result: that runner died mid-unit.
  await Bun.write(join(h.storage, 'observations', identity!, 'baseline-q02.json.claim'), '');
  const first = await runFresh(h.loaded, () => {}, h.deps);
  expect(first.identity).toBe(identity!);
  expect(await h.baselineLog()).toEqual(['prepare', 'search', 'search']);
  expect(await h.observerLog()).toEqual(['Question q01?', 'Question q02?', 'Question q03?']);
  const summary = await h.summary(first.path);
  expect(kinds(summary.observations)).toEqual([
    'baseline-q01:actual',
    'proposal-q01:actual',
    'baseline-q02:interrupted',
    'proposal-q02:actual',
    'baseline-q03:actual',
    'proposal-q03:actual',
  ]);
  // Proposal prepare is billed 1e-6 per call; the baseline prepare and each
  // baseline search are charged their full reservation, interrupted or not.
  const prepareBaseline = 16 * h.loaded.projects[0]!.bytes * 2e-8;
  expect(summary.spending.chargedUsd).toBeCloseTo(prepareBaseline + 3 * 0.001 + 3 * 0.3, 4);
  const again = await runFresh(h.loaded, () => {}, h.deps);
  expect(again).toEqual(first);
  expect(await h.baselineLog()).toHaveLength(3);
  expect(await h.observerLog()).toHaveLength(3);
});

test('the cap stops the run before a unit that might exceed it', async () => {
  const h = await harness({ capUsd: 0.7 });
  const result = await runFresh(h.loaded, () => {}, h.deps);
  expect(result.spending.stopped).toBe(true);
  expect(result.spending.chargedUsd).toBeLessThan(0.7);
  expect(await h.observerLog()).toEqual(['Question q01?']);
  expect(kinds((await h.summary(result.path)).observations)).toEqual([
    'baseline-q01:actual',
    'proposal-q01:actual',
    'baseline-q02:actual',
    'proposal-q02:not-run',
    'baseline-q03:not-run',
    'proposal-q03:not-run',
  ]);
});

test('storage with another run identity refuses to run', async () => {
  const h = await harness();
  const { identity } = await runFresh(h.loaded, () => {}, h.deps);
  const other = 'f'.repeat(64);
  mkdirSync(join(h.storage, 'observations', other));
  await expect(runFresh(h.loaded, () => {}, h.deps)).rejects.toThrow('more than one run identity');
  renameSync(join(h.storage, 'observations', identity), join(h.storage, 'observations', 'gone'));
  await expect(runFresh(h.loaded, () => {}, h.deps)).rejects.toThrow('another run identity');
  expect(await h.observerLog()).toHaveLength(3);
});

test('a dirty tree or a product other than the pinned build is refused before paid calls', async () => {
  const h = await harness();
  await Bun.write(join(h.repo, 'untracked.txt'), 'x');
  await expect(runFresh(h.loaded, () => {}, h.deps)).rejects.toThrow(
    'Commit or remove all changes',
  );
  await git(h.repo, 'add', '.');
  await git(h.repo, 'commit', '-qm', 'unrelated');
  h.loaded.freeze.systems.proposal.build.srcTree = 'a'.repeat(40);
  await expect(runFresh(h.loaded, () => {}, h.deps)).rejects.toThrow(
    'differs from the pinned build',
  );
  h.loaded.freeze.systems.proposal.build = Object.fromEntries(
    PIN_KEYS.map((key) => [key, null]),
  ) as ProductPin;
  await expect(runFresh(h.loaded, () => {}, h.deps)).rejects.toThrow('no product pin yet');
  expect(h.requests).toEqual([]);
  expect(await h.baselineLog()).toEqual([]);
});

test('untracked files count even when git status is configured to hide them', async () => {
  const h = await harness();
  await git(h.repo, 'config', 'status.showUntrackedFiles', 'no');
  mkdirSync(join(h.repo, 'src/extra'));
  await Bun.write(join(h.repo, 'src/extra/b.ts'), 'export const b = 2;\n');
  await expect(runFresh(h.loaded, () => {}, h.deps)).rejects.toThrow(
    'Commit or remove all changes',
  );
  expect(h.requests).toEqual([]);
});

test('a product change mid-run stops the run for good, without a summary', async () => {
  const h = await harness();
  // The fake observer edits src/ on its first search.
  await Bun.write(join(h.repo, '../mutate'), '');
  await expect(runFresh(h.loaded, () => {}, h.deps)).rejects.toThrow(
    'The product changed during the run',
  );
  expect(await h.observerLog()).toEqual(['Question q01?']);
  expect(await h.baselineLog()).toEqual(['prepare', 'search']);
  expect(readdirSync(h.storage).filter((name) => name.startsWith('observations-'))).toEqual([]);
  expect(await Bun.file(join(h.storage, 'product-changed.json')).exists()).toBe(true);
  // Restoring the code does not make the storage usable again.
  await git(h.repo, 'checkout', '--', 'src');
  await expect(runFresh(h.loaded, () => {}, h.deps)).rejects.toThrow('cannot be resumed');
  expect(await h.observerLog()).toHaveLength(1);
});

test('a failed prepare is recorded and charged, then retried up to three attempts', async () => {
  const once = await harness({ prepareFailures: 1 });
  const result = await runFresh(once.loaded, () => {}, once.deps);
  const setup = (await once.summary(result.path)).setup;
  expect(setup.map((r) => `${r.system}-${r.attempt}:${r.outcome}`)).toEqual([
    'baseline-1:failed',
    'baseline-2:prepared',
    'proposal-1:prepared',
  ]);
  const reservation = 16 * once.loaded.projects[0]!.bytes * 2e-8;
  expect(result.spending.chargedUsd).toBeCloseTo(2 * reservation + 3 * 0.001 + 3 * 0.3, 4);
  const thrice = await harness({ prepareFailures: 3 });
  await expect(runFresh(thrice.loaded, () => {}, thrice.deps)).rejects.toThrow(
    'Prepare failed 3 times: baseline/p',
  );
  expect(await thrice.baselineLog()).toEqual(['prepare', 'prepare', 'prepare']);
  expect(await thrice.observerLog()).toEqual([]);
});

// Once its "pin product" commit lands, no unpinned freeze has the reviewed
// digest; the pinned freeze is then covered by the digest and validation tests.
for (const profile of Object.values(PROFILES)) {
  const frozen = (await Bun.file(profile.freeze).json()) as FreshFreeze;
  const alreadyPinned = Object.values(frozen.systems.proposal.build).some((id) => id !== null);
  test.skipIf(alreadyPinned)(
    `pin writes the HEAD build into the ${profile.evaluation} freeze and rebinds its digest once`,
    async () => {
      const repo = join(fixture(), 'repo');
      const contract = 'scripts/retrieval-eval/fresh-contract.ts';
      for (const path of [
        profile.freeze,
        profile.document,
        contract,
        PIN_PATHS.observer,
        PIN_PATHS.excerpts,
        'src/a.ts',
      ])
        await Bun.write(join(repo, path), path === 'src/a.ts' ? 'x\n' : Bun.file(path));
      const original = Object.fromEntries(
        await Promise.all(
          [profile.document, contract].map(async (path) => [path, await Bun.file(path).text()]),
        ),
      );
      await Bun.write(join(repo, 'package.json'), '{}\n');
      await Bun.write(join(repo, 'bun.lock'), '{}\n');
      await Bun.write(join(repo, '.oxfmtrc.json'), Bun.file('.oxfmtrc.json'));
      symlinkSync(resolve('node_modules'), join(repo, 'node_modules'));
      await git(repo, 'init', '-q');
      await git(repo, 'add', '.');
      await git(repo, 'commit', '-qm', 'product');
      const pinned = await pinProduct(repo, profile.evaluation);
      const ids = (
        await git(repo, 'rev-parse', ...PIN_KEYS.map((key) => `HEAD:${PIN_PATHS[key]}`))
      ).split('\n');
      expect(pinned.build).toEqual(
        Object.fromEntries(PIN_KEYS.map((key, i) => [key, ids[i]!])) as ProductPin,
      );
      const freezeBytes = await Bun.file(join(repo, profile.freeze)).bytes();
      expect(hash(freezeBytes)).toBe(pinned.freezeSha256);
      // Nothing but the build pin changes in the freeze.
      const after = JSON.parse(new TextDecoder().decode(freezeBytes)) as FreshFreeze;
      expect(after.systems.proposal.build).toEqual(pinned.build);
      after.systems.proposal.build = frozen.systems.proposal.build;
      expect(after).toEqual(frozen);
      const formatted = Bun.spawnSync(
        [process.execPath, 'fmt', '--no-script', '--check', profile.freeze],
        { cwd: repo },
      );
      expect(formatted.exitCode).toBe(0);
      for (const path of [profile.document, contract]) {
        // Nothing but the digest changes in the contract and the document.
        const text = await Bun.file(join(repo, path)).text();
        expect(text.split(pinned.freezeSha256)).toEqual(
          original[path]!.split(profile.freezeSha256),
        );
      }
      await expect(pinProduct(repo, profile.evaluation)).rejects.toThrow('reviewed digest');
    },
  );
}
