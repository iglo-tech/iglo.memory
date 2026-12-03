import { mkdir, open, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { proposalExcerpts } from '@/scripts/retrieval-eval/proposal';
import { proposalObserver } from '@/scripts/retrieval-eval/proposal-observation';
import {
  check,
  hash,
  object,
  parseCorpus,
  serialize,
  validateSources,
} from '@/scripts/retrieval-eval/corpus';
import {
  chargeAttempts,
  chargeTotal,
  currentPrices,
  priceIncreases,
  SpendingCap,
  type Charge,
} from '@/scripts/retrieval-eval/fresh-cost';
import {
  validateFreshFreeze,
  validateFreshLabels,
  verifyFrozenBytes,
  type FreshFreeze,
} from '@/scripts/retrieval-eval/fresh-contract';
import {
  computeFresh,
  type FreshObservation,
  type FreshSystem,
} from '@/scripts/retrieval-eval/fresh-score';
import type { Question } from '@/scripts/retrieval-eval/labels';
import {
  capture,
  parseObservation,
  publishOnce,
  runUnit,
  type Observation,
} from '@/scripts/retrieval-eval/records';
import { mapExcerpt, type Excerpt } from '@/scripts/retrieval-eval/scoring';
import { readConfig } from '@/src/config';
import { embed } from '@/src/embedding';
import { prepare } from '@/src/prepare';
import { readSnapshot } from '@/src/store';

export type FreshConfig = {
  repository: string;
  freeze: string;
  freezeSha256: string;
  corpusRoot: string;
  storage: string;
  baselineExecutable: string;
  baselineExecutableSha256: string;
  bun: string;
};
export type Loaded = {
  config: FreshConfig;
  freeze: FreshFreeze;
  questions: Question[];
  sources: Map<string, string>;
  projects: { id: string; bytes: number }[];
  hashes: { freeze: string; labels: string; corpus: string };
};

const absolute = (value: unknown) =>
  typeof value === 'string' && isAbsolute(value) && resolve(value) === value;
export function parseFreshConfig(value: unknown): FreshConfig {
  const c = object(value);
  for (const key of ['repository', 'corpusRoot', 'storage', 'baselineExecutable', 'bun'])
    check(absolute(c[key]), `Config ${key} must be an absolute path`);
  check(
    typeof c.freeze === 'string' && !isAbsolute(c.freeze),
    'Config freeze must be repository relative',
  );
  for (const key of ['freezeSha256', 'baselineExecutableSha256'])
    check(typeof c[key] === 'string' && /^[a-f0-9]{64}$/.test(c[key]), `Invalid ${key}`);
  return c as FreshConfig;
}

export async function loadFresh(config: FreshConfig): Promise<Loaded> {
  const freezeBytes = await Bun.file(join(config.repository, config.freeze)).bytes();
  verifyFrozenBytes(freezeBytes, config.freezeSha256, 'Fresh freeze');
  const freeze = validateFreshFreeze(JSON.parse(new TextDecoder().decode(freezeBytes)));
  const corpusBytes = await Bun.file(join(config.repository, freeze.corpus.path)).bytes();
  verifyFrozenBytes(corpusBytes, freeze.corpus.sha256, 'Corpus manifest');
  const corpus = parseCorpus(JSON.parse(new TextDecoder().decode(corpusBytes)));
  const sources = await validateSources(corpus, config.corpusRoot);
  const labelBytes = await Bun.file(join(config.repository, freeze.labels.path)).bytes();
  verifyFrozenBytes(labelBytes, freeze.labels.sha256, 'Fresh labels');
  const labels = validateFreshLabels(JSON.parse(new TextDecoder().decode(labelBytes)), sources);
  verifyFrozenBytes(
    await Bun.file(config.baselineExecutable).bytes(),
    config.baselineExecutableSha256,
    'Baseline executable',
  );
  return {
    config,
    freeze,
    questions: labels.questions,
    sources,
    projects: corpus.projects.map((p) => ({
      id: p.id,
      bytes: p.files.reduce((n, f) => n + f.bytes, 0),
    })),
    hashes: {
      freeze: config.freezeSha256,
      labels: freeze.labels.sha256,
      corpus: freeze.corpus.sha256,
    },
  };
}

const environment = () => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: process.env.LANG,
});
const root = (loaded: Loaded, system: FreshSystem, project: string) =>
  join(loaded.config.storage, 'roots', system, project);
const modelFor = (loaded: Loaded, system: FreshSystem) =>
  loaded.freeze.systems[system].embeddingModel;
/** Upper bound for a whole prepare: frozen multiplier × source bytes × price. */
export const prepareReservation = (loaded: Loaded, system: FreshSystem, bytes: number) =>
  loaded.freeze.spending.reservations.prepareBytesMultiplier *
  bytes *
  loaded.freeze.spending.prices.embedding[modelFor(loaded, system)]!;

async function exists(path: string) {
  try {
    await readdir(path);
    return true;
  } catch {
    return Bun.file(path).exists();
  }
}
async function spawn(command: string[], cwd: string) {
  const proc = Bun.spawn(command, { cwd, env: environment(), stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

/** Each system gets its own copy of the validated sources and its own index. */
async function createRoot(loaded: Loaded, system: FreshSystem, project: string) {
  const directory = root(loaded, system, project);
  check(!(await exists(directory)), `Root exists without setup evidence: ${directory}`);
  for (const [key, text] of loaded.sources) {
    if (!key.startsWith(`${project}/`)) continue;
    await Bun.write(join(directory, key.slice(project.length + 1)), text);
  }
  for (const name of ['decisions', 'inbox']) await mkdir(join(directory, '.agent', name));
  await Bun.write(
    join(directory, '.agent/memory.json'),
    JSON.stringify({ project, embedding: { model: modelFor(loaded, system) } }, null, 2) + '\n',
  );
  const init = await spawn(['git', 'init', '-q'], directory);
  check(init.code === 0, `git init failed in ${directory}`);
  return directory;
}

type SetupEvidence = {
  version: 1;
  system: FreshSystem;
  project: string;
  elapsedMs: number;
  result: unknown;
  snapshotSha256: string;
  charge: Charge;
  chargeRule: string;
};

async function prepareProposal(directory: string, loaded: Loaded) {
  // Prepare responses hold up to 64 vectors of 4096 floats; keep them for cost.
  const observer = proposalObserver(fetch, 256 * 1024 * 1024);
  const result = await prepare(
    directory,
    readConfig(directory),
    (inputs, model, key, dimensions, _request, sleep, options) =>
      embed(inputs, model, key, dimensions, observer.fetch, sleep, options),
  );
  return { result, charge: chargeAttempts(observer.requests, loaded.freeze.spending.prices) };
}

/** Prepare once per system and project. An interrupted prepare is never retried. */
async function setup(loaded: Loaded, cap: SpendingCap, log: (line: string) => void) {
  const evidence: SetupEvidence[] = [];
  await mkdir(join(loaded.config.storage, 'setup'), { recursive: true, mode: 0o700 });
  for (const system of ['baseline', 'proposal'] as const)
    for (const project of loaded.projects) {
      const path = join(loaded.config.storage, 'setup', `${system}-${project.id}.json`);
      if (await Bun.file(path).exists()) {
        const saved = (await Bun.file(path).json()) as SetupEvidence;
        cap.charge(chargeTotal(saved.charge));
        evidence.push(saved);
        continue;
      }
      const reservation = prepareReservation(loaded, system, project.bytes);
      check(
        !(await Bun.file(`${path}.claim`).exists()),
        `Interrupted prepare: ${system}/${project.id}; investigate, do not retry`,
      );
      check(cap.admits(reservation), `Spending cap stops prepare: ${system}/${project.id}`);
      const claim = await open(`${path}.claim`, 'wx', 0o600);
      await claim.close();
      const directory = await createRoot(loaded, system, project.id);
      const started = performance.now();
      let result: unknown, charge: Charge, rule: string;
      if (system === 'baseline') {
        const run = await spawn([loaded.config.baselineExecutable, 'prepare'], directory);
        check(run.code === 0, `Baseline prepare failed: ${project.id}: ${run.stdout.trim()}`);
        result = JSON.parse(run.stdout);
        // The pinned executable does not expose usage: charge the full reservation.
        charge = {
          knownUsd: 0,
          boundedUsd: reservation,
          unknownAttempts: 0,
          boundViolations: 0,
          attempts: 0,
        };
        rule = 'Stock executable: frozen reservation charged in full';
      } else {
        const prepared = await prepareProposal(directory, loaded);
        result = prepared.result;
        charge = prepared.charge;
        rule = 'Known billed cost plus upper bounds for attempts without known cost';
      }
      cap.charge(chargeTotal(charge));
      const row: SetupEvidence = {
        version: 1,
        system,
        project: project.id,
        elapsedMs: performance.now() - started,
        result,
        snapshotSha256: hash(
          await Bun.file(join(directory, '.agent/memory-index/snapshot.json')).bytes(),
        ),
        charge,
        chargeRule: rule,
      };
      await publishOnce(path, row);
      evidence.push(row);
      log(`prepared ${system}/${project.id}: charged $${chargeTotal(charge).toFixed(6)}`);
    }
  return evidence;
}

/** Baseline snippets repeat source text at times; the reported start line picks one. */
export function freshBaselineExcerpts(
  value: unknown,
  project: string,
  sources: Map<string, string>,
): Excerpt[] {
  const rootValue = object(value);
  check(
    Array.isArray(rootValue.results) && rootValue.results.length <= 8,
    'Invalid baseline response',
  );
  return rootValue.results.map((item) => {
    const r = object(item);
    check(typeof r.source === 'string' && typeof r.snippet === 'string', 'Invalid result');
    const chars = Array.from(r.snippet);
    const text =
      chars.length === 401 && chars[400] === '…' ? chars.slice(0, 400).join('') : r.snippet;
    const body = sources.get(`${project}/${r.source}`);
    const mapped = mapExcerpt(r.source, text, body);
    if (mapped.mapping === 'exact' || !body || !Number.isSafeInteger(r.startLine)) return mapped;
    const starts: number[] = [];
    for (let at = body.indexOf(text); at !== -1; at = body.indexOf(text, at + 1)) {
      const prefix = body.slice(0, at);
      if (prefix.split('\n').length === r.startLine) starts.push(Array.from(prefix).length);
    }
    if (starts.length !== 1) return mapped;
    return { ...mapped, start: starts[0]!, end: starts[0]! + Array.from(text).length };
  });
}

type UnitRecord = { observation: Observation | null; kind: FreshObservation['kind'] };
const unitName = (system: FreshSystem, question: string) => `${system}-${question}`;

export function freshCharge(
  loaded: Loaded,
  system: FreshSystem,
  observation: Observation | null,
): Charge {
  const reservations = loaded.freeze.spending.reservations;
  const full = (usd: number): Charge => ({
    knownUsd: 0,
    boundedUsd: usd,
    unknownAttempts: 0,
    boundViolations: 0,
    attempts: 0,
  });
  if (system === 'baseline') return full(reservations.baselineSearchUsd);
  if (!observation) return full(reservations.proposalSearchUsd);
  try {
    const output = object(JSON.parse(observation.stdout));
    check(Array.isArray(output.requests), 'Missing captured requests');
    return chargeAttempts(output.requests as never, loaded.freeze.spending.prices);
  } catch {
    // A crashed observer leaves no request ledger; charge its whole reservation.
    return full(reservations.proposalSearchUsd);
  }
}

function excerptsFor(
  loaded: Loaded,
  system: FreshSystem,
  question: Question,
  observation: Observation,
) {
  if (observation.exitCode !== 0 || observation.timedOut) return { failed: true, excerpts: [] };
  try {
    if (system === 'baseline')
      return {
        failed: false,
        excerpts: freshBaselineExcerpts(
          JSON.parse(observation.stdout),
          question.project,
          loaded.sources,
        ),
      };
    const directory = root(loaded, 'proposal', question.project);
    const output = object(JSON.parse(observation.stdout));
    check(output.status === 'PASS', 'Observer reported failure');
    return {
      failed: false,
      excerpts: proposalExcerpts(
        output.result,
        readSnapshot(directory, readConfig(directory)),
        loaded.sources,
      ),
    };
  } catch {
    return { failed: true, excerpts: [] };
  }
}

/** Per question: baseline, then proposal. Each unit runs at most once. */
export async function runFresh(loaded: Loaded, log: (line: string) => void = console.error) {
  // Before any paid call: the bound commit must be what runs, and prices must
  // not exceed the frozen values the bounds use.
  const dirty = await spawn(
    ['git', 'status', '--porcelain', '--untracked-files=no', '--', 'src', 'scripts', 'docs'],
    loaded.config.repository,
  );
  check(dirty.code === 0 && dirty.stdout === '', 'Commit tracked changes before a fresh run');
  const head = (await spawn(['git', 'rev-parse', 'HEAD'], loaded.config.repository)).stdout.trim();
  const cap = new SpendingCap(loaded.freeze.spending.capUsd);
  const frozen = loaded.freeze.spending.prices;
  const increases = priceIncreases(frozen, await currentPrices(pricedModels(loaded)));
  check(!increases.length, `Prices rose above frozen values: ${increases.join(', ')}`);
  const setupEvidence = await setup(loaded, cap, log);
  const inputs = {
    version: 1,
    hashes: loaded.hashes,
    repositoryHead: head,
    baselineExecutableSha256: loaded.config.baselineExecutableSha256,
    runnerBun: Bun.version,
    observerBun: {
      version: (
        await spawn([loaded.config.bun, '--version'], loaded.config.repository)
      ).stdout.trim(),
      sha256: hash(await Bun.file(loaded.config.bun).bytes()),
    },
    setup: hash(serialize(setupEvidence)),
  };
  const outputs = join(loaded.config.storage, 'observations');
  const identity = hash(serialize(inputs));
  const directory = join(outputs, identity);
  // Rebuild the ledger from durable files so a resumed run charges past work.
  const records = new Map<string, UnitRecord>();
  if (await exists(directory))
    for (const name of await readdir(directory)) {
      const match = /^((?:baseline|proposal)-[a-z][0-9]{2})\.json(\.claim)?$/.exec(name);
      if (!match) continue;
      const unit = match[1]!;
      if (match[2]) {
        if (!(await Bun.file(join(directory, `${unit}.json`)).exists()))
          records.set(unit, { observation: null, kind: 'interrupted' });
      } else
        records.set(unit, {
          observation: parseObservation(
            await Bun.file(join(directory, name)).json(),
            identity,
            unit,
          ),
          kind: 'actual',
        });
    }
  for (const [unit, record] of records)
    cap.charge(
      chargeTotal(freshCharge(loaded, unit.split('-')[0] as FreshSystem, record.observation)),
    );
  let stopped = false;
  for (const question of loaded.questions)
    for (const system of ['baseline', 'proposal'] as const) {
      const unit = unitName(system, question.id);
      if (records.has(unit) || stopped) continue;
      const reservation =
        system === 'baseline'
          ? loaded.freeze.spending.reservations.baselineSearchUsd
          : loaded.freeze.spending.reservations.proposalSearchUsd;
      if (!cap.admits(reservation)) {
        stopped = true;
        log(`spending cap reached before ${unit}; remaining units are not run`);
        continue;
      }
      const cwd =
        system === 'baseline'
          ? root(loaded, 'baseline', question.project)
          : loaded.config.repository;
      const command =
        system === 'baseline'
          ? [loaded.config.baselineExecutable, 'search', question.question]
          : [
              loaded.config.bun,
              join(loaded.config.repository, 'scripts/retrieval-eval/proposal-observation.ts'),
              root(loaded, 'proposal', question.project),
              question.question,
            ];
      let observation: Observation | null = null;
      try {
        observation = await runUnit(outputs, inputs, unit, (id) =>
          capture(command, cwd, id, unit, loaded.freeze.execution.timeoutMs, environment()),
        );
      } catch (error) {
        // A held claim means an earlier runner died mid-unit: never repeat it.
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
      }
      records.set(unit, { observation, kind: observation ? 'actual' : 'interrupted' });
      const charge = freshCharge(loaded, system, observation);
      cap.charge(chargeTotal(charge));
      log(
        `${unit}: ${observation ? `exit ${observation.exitCode}` : 'interrupted'}, charged $${chargeTotal(charge).toFixed(6)}, total $${cap.spentUsd.toFixed(6)}`,
      );
    }
  const observations: FreshObservation[] = [];
  for (const question of loaded.questions)
    for (const system of ['baseline', 'proposal'] as const) {
      const record = records.get(unitName(system, question.id));
      if (!record) {
        observations.push({
          question: question.id,
          system,
          kind: 'not-run',
          elapsedMs: null,
          failed: true,
          excerpts: [],
          charge: null,
        });
        continue;
      }
      const scored = record.observation
        ? excerptsFor(loaded, system, question, record.observation)
        : { failed: true, excerpts: [] };
      observations.push({
        question: question.id,
        system,
        kind: record.kind,
        elapsedMs: record.observation?.elapsedMs ?? null,
        failed: scored.failed,
        excerpts: scored.excerpts,
        charge: record.observation ? freshCharge(loaded, system, record.observation) : null,
      });
    }
  const summary = {
    version: 1,
    identity,
    inputs,
    setup: setupEvidence,
    spending: { capUsd: cap.capUsd, chargedUsd: cap.spentUsd, stopped },
    observations,
  };
  const path = join(loaded.config.storage, `observations-${identity}.json`);
  if (await Bun.file(path).exists())
    check((await Bun.file(path).text()) === serialize(summary), 'Observation summary differs');
  else await publishOnce(path, summary);
  return { path, identity, spending: summary.spending };
}

export const pricedModels = (loaded: Loaded) => ({
  embedding: [
    loaded.freeze.systems.baseline.embeddingModel,
    loaded.freeze.systems.proposal.embeddingModel,
  ],
  chat: [loaded.freeze.systems.proposal.expansionModel],
  rerank: [loaded.freeze.systems.proposal.rerankModel],
});

/**
 * Blind review packet: every distinct displayed excerpt per question, without
 * system names or ranks, in a seeded shuffled order.
 */
export function reviewPacket(questions: Question[], observations: FreshObservation[]) {
  let state = 20260905;
  const random = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  return questions.map((question) => {
    const seen = new Map<string, Excerpt>();
    for (const row of observations)
      if (row.question === question.id && !row.failed)
        for (const excerpt of row.excerpts.slice(0, 8))
          seen.set(
            JSON.stringify([excerpt.source, excerpt.start, excerpt.end, excerpt.text]),
            excerpt,
          );
    const items = [...seen.values()];
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [items[i], items[j]] = [items[j]!, items[i]!];
    }
    return {
      question: question.id,
      project: question.project,
      text: question.question,
      answerable: question.answerable,
      intendedReading: question.reason,
      facets: question.facets,
      renderings: items.map(({ source, text, start, end }) => ({ source, text, start, end })),
    };
  });
}

export async function main(args: string[]) {
  const [command, configPath, reviewPath] = args;
  check(
    (command === 'run' || command === 'packet' || command === 'score') && configPath,
    'Usage: bun scripts/retrieval-eval/fresh-run.ts run|packet|score CONFIG.json [REVIEW.json]',
  );
  const loaded = await loadFresh(parseFreshConfig(await Bun.file(configPath).json()));
  if (command === 'run') return runFresh(loaded);
  const summaries = (await readdir(loaded.config.storage)).filter((n) =>
    /^observations-[a-f0-9]{64}\.json$/.test(n),
  );
  check(summaries.length === 1, 'Expected exactly one observation summary');
  const summaryPath = join(loaded.config.storage, summaries[0]!);
  const summaryBytes = await Bun.file(summaryPath).bytes();
  const summary = JSON.parse(new TextDecoder().decode(summaryBytes));
  if (command === 'packet') {
    const path = join(loaded.config.storage, 'review-packet.json');
    await publishOnce(path, {
      version: 1,
      observationsSha256: hash(summaryBytes),
      questions: reviewPacket(loaded.questions, summary.observations),
    });
    return { path };
  }
  check(typeof reviewPath === 'string', 'Score needs the reviewed common sidecar');
  const result = computeFresh(
    loaded.freeze,
    loaded.hashes.freeze,
    loaded.questions,
    await Bun.file(reviewPath).json(),
    {
      releaseFreeze: loaded.hashes.freeze,
      labels: loaded.hashes.labels,
      observations: hash(summaryBytes),
    },
    loaded.sources,
    summary.observations,
    summary.spending,
  );
  const path = join(dirname(summaryPath), 'results.json');
  await publishOnce(path, result);
  return { path, decision: result.decision };
}

if (import.meta.main) {
  try {
    console.log(serialize(await main(Bun.argv.slice(2))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Fresh evaluation failed');
    process.exitCode = 1;
  }
}
