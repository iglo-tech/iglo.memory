import { mkdir, mkdtemp, open, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { proposalExcerpts } from '@/scripts/retrieval-eval/proposal';
import {
  proposalObserver,
  EXPANSION_EFFORTS,
  variantEnvironment,
  type ProposalVariant,
} from '@/scripts/retrieval-eval/proposal-observation';
import { keyDelta, readKeyUsage, type KeyUsage } from '@/scripts/retrieval-eval/key-usage';
import {
  check,
  hash,
  object,
  parseCorpus,
  serialize,
  validateSources,
} from '@/scripts/retrieval-eval/corpus';
import {
  costBreakdown,
  preflight,
  searchDryRun,
  type CallCounts,
  type CostRow,
  type SkippedDocument,
} from '@/scripts/retrieval-eval/cost-preflight';
import {
  chargeAttempts,
  chargeTotal,
  currentPrices,
  priceIncreases,
  SpendingCap,
  type CapturedAttempt,
  type Charge,
} from '@/scripts/retrieval-eval/fresh-cost';
import { startPaidProxy, type PaidProxy } from '@/scripts/retrieval-eval/paid-proxy';
import {
  PIN_KEYS,
  PROFILES,
  profileForFreeze,
  PIN_PATHS,
  requireProductPin,
  validateFreshFreeze,
  validateFreshLabels,
  verifyFrozenBytes,
  type Evaluation,
  type EvaluationProfile,
  type FreshFreeze,
  type ProductPin,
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
import {
  DEFAULT_MODEL,
  DEFAULT_RERANK_MODEL,
  EXPANSION_ENABLED,
  EXPANSION_MODEL,
  readConfig,
} from '@/src/config';
import { requireCredential } from '@/src/credentials';
import { AppError } from '@/src/errors';
import { prepare } from '@/src/prepare';
import { readSnapshot } from '@/src/store';
import { costSince, PaidCache, type Attempt } from '@/src/paid-cache';

export type FreshConfig = {
  repository: string;
  freeze: string;
  freezeSha256: string;
  corpusRoot: string;
  storage: string;
  baselineExecutable: string;
  baselineExecutableSha256: string;
  bun: string;
  /**
   * Shared paid-call cache (absolute). With it, both systems reuse paid results
   * across runs and the stock baseline runs behind the caching proxy, charged
   * its billed usage. Without it, nothing is cached and the baseline is charged
   * its frozen reservations, as before.
   */
  cache?: string;
  /** Baseline checkout whose chunker the preflight runs (absolute). */
  baselineSource?: string;
  /**
   * `measurement` is a cost run, not a gate: no product pin or clean tree is
   * required, and `questions`, `corpusManifest` and `capUsd` may replace the
   * frozen ones.
   */
  mode?: 'frozen' | 'measurement';
  /** Measurement only: JSON list of `{ id, project, question }`, unlabeled. */
  questions?: string;
  /** Measurement only: a corpus manifest replacing the frozen one (absolute). */
  corpusManifest?: string;
  /** Measurement only: spending cap replacing the frozen one. */
  capUsd?: number;
  /**
   * Measurement only: another expansion or rerank model for the proposal, or
   * `null` to turn that stage off. A model without a frozen price is priced
   * from the public price list before the preflight.
   */
  proposal?: ProposalVariant;
};
export type Loaded = {
  config: FreshConfig;
  profile: EvaluationProfile;
  freeze: FreshFreeze;
  questions: Question[];
  sources: Map<string, string>;
  projects: { id: string; bytes: number }[];
  hashes: { freeze: string; labels: string; corpus: string };
  /** Documents left out of both systems' roots, by `project/path`. */
  skipped?: Map<string, SkippedDocument>;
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
  for (const key of ['cache', 'baselineSource', 'questions', 'corpusManifest'])
    check(c[key] === undefined || absolute(c[key]), `Config ${key} must be an absolute path`);
  check(
    c.mode === undefined || c.mode === 'frozen' || c.mode === 'measurement',
    'Invalid config mode',
  );
  if (c.mode !== 'measurement')
    check(
      c.questions === undefined &&
        c.corpusManifest === undefined &&
        c.capUsd === undefined &&
        c.proposal === undefined,
      'Only a measurement run may replace questions, corpus, cap or models',
    );
  if (c.proposal !== undefined) {
    const variant = object(c.proposal);
    for (const [field, value] of Object.entries(variant))
      check(
        field === 'expansionEffort'
          ? EXPANSION_EFFORTS.includes(value as string)
          : (field === 'expansionModel' || field === 'rerankModel') &&
              (value === null || (typeof value === 'string' && /^[\w.-]+\/[\w.:-]+$/.test(value))),
        `Invalid proposal variant ${field}`,
      );
  }
  check(
    c.capUsd === undefined ||
      (typeof c.capUsd === 'number' && Number.isFinite(c.capUsd) && c.capUsd > 0),
    'Invalid capUsd',
  );
  return c as FreshConfig;
}

export async function loadFresh(config: FreshConfig): Promise<Loaded> {
  // The freeze path selects the evaluation; each accepts only its reviewed digest.
  const profile = profileForFreeze(config.freeze);
  check(config.freezeSha256 === profile.freezeSha256, 'Config names another freeze digest');
  const freezeBytes = await Bun.file(join(config.repository, config.freeze)).bytes();
  verifyFrozenBytes(freezeBytes, config.freezeSha256, 'Fresh freeze');
  const freeze = validateFreshFreeze(JSON.parse(new TextDecoder().decode(freezeBytes)), profile);
  const corpusBytes = await Bun.file(
    config.corpusManifest ?? join(config.repository, freeze.corpus.path),
  ).bytes();
  if (!config.corpusManifest)
    verifyFrozenBytes(corpusBytes, freeze.corpus.sha256, 'Corpus manifest');
  const corpus = parseCorpus(JSON.parse(new TextDecoder().decode(corpusBytes)));
  const sources = await validateSources(corpus, config.corpusRoot);
  let questions: Question[];
  let labelsHash: string;
  if (config.questions) {
    const bytes = await Bun.file(config.questions).bytes();
    questions = measurementQuestions(
      JSON.parse(new TextDecoder().decode(bytes)),
      corpus.projects.map((p) => p.id),
    );
    labelsHash = hash(bytes);
  } else {
    const labelBytes = await Bun.file(join(config.repository, freeze.labels.path)).bytes();
    verifyFrozenBytes(labelBytes, freeze.labels.sha256, 'Fresh labels');
    questions = validateFreshLabels(
      JSON.parse(new TextDecoder().decode(labelBytes)),
      sources,
      'reviewed',
      profile,
    ).questions;
    labelsHash = freeze.labels.sha256;
  }
  verifyFrozenBytes(
    await Bun.file(config.baselineExecutable).bytes(),
    config.baselineExecutableSha256,
    'Baseline executable',
  );
  return {
    config,
    profile,
    freeze,
    questions,
    sources,
    projects: corpus.projects.map((p) => ({
      id: p.id,
      bytes: p.files.reduce((n, f) => n + f.bytes, 0),
    })),
    hashes: {
      freeze: config.freezeSha256,
      labels: labelsHash,
      corpus: hash(corpusBytes),
    },
  };
}

/** Unlabeled questions for a cost measurement: `{ id, project, question }` each. */
export function measurementQuestions(value: unknown, projects: string[]): Question[] {
  check(Array.isArray(value) && value.length > 0, 'Questions must be a nonempty list');
  const ids = new Set<string>();
  return value.map((item) => {
    const row = object(item);
    check(
      typeof row.id === 'string' && /^[a-z][0-9]{2}$/.test(row.id) && !ids.has(row.id),
      'Invalid or duplicate question ID',
    );
    ids.add(row.id);
    check(
      typeof row.project === 'string' && projects.includes(row.project),
      `Unknown project for ${row.id}`,
    );
    check(
      typeof row.question === 'string' && row.question.trim().length > 0,
      `Empty question ${row.id}`,
    );
    return {
      id: row.id,
      project: row.project,
      question: row.question,
      family: `measurement-${row.id}`,
      slice: 'paraphrase',
      secondary: [],
      split: 'held-out',
      answerable: true,
      facets: [],
      reason: 'Unlabeled cost-measurement question',
      evidence: [],
    };
  });
}

const environment = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: process.env.LANG,
  ...extra,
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
async function spawn(command: string[], cwd: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn(command, {
    cwd,
    env: environment(env),
    stdout: 'pipe',
    stderr: 'pipe',
  });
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
    if (!key.startsWith(`${project}/`) || loaded.skipped?.has(key)) continue;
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

export type SetupEvidence = {
  version: 1;
  system: FreshSystem;
  project: string;
  attempt: number;
  outcome: 'prepared' | 'failed';
  failure: string | null;
  elapsedMs: number;
  result: unknown;
  snapshotSha256: string | null;
  charge: Charge;
  chargeRule: string;
  /** Cached and paid calls, and billed dollars; absent before the paid-call cache. */
  calls?: CallCounts | null;
  spentUsd?: number;
  unknownCostRequests?: number;
  /** Documents removed from this project after the provider rejected them. */
  skippedDocuments?: SkippedDocument[];
};
/** Paid transport and credential; tests replace them, a real run never does. */
export type FreshDeps = { request: typeof fetch; credential: () => string };
const defaultDeps = (): FreshDeps => ({ request: fetch, credential: requireCredential });

type Usage = { calls: CallCounts | null; spentUsd: number; unknownCostRequests: number };
const usageSince = (cache: PaidCache, mark: ReturnType<PaidCache['mark']>): Usage => {
  const cost = costSince(cache, mark);
  return {
    calls: cost.calls,
    spentUsd: cost.spentUsd,
    unknownCostRequests: cost.unknownCostRequests,
  };
};
/** A proxy attempt in the shape the frozen cost model charges. */
export const capturedAttempt = (attempt: Attempt): CapturedAttempt => ({
  endpoint: attempt.endpoint,
  payload: attempt.payload,
  outcome: attempt.status === null ? 'TRANSPORT_FAILED' : 'RESPONSE',
  ...(attempt.status === null ? {} : { status: attempt.status }),
  cost: attempt.cost,
});

async function prepareProposal(
  directory: string,
  loaded: Loaded,
  deps: FreshDeps,
  cache: PaidCache,
  capUsd: number,
) {
  // Prepare responses hold up to 64 vectors of 4096 floats; keep them for cost.
  const observer = proposalObserver(deps.request, 256 * 1024 * 1024);
  const charge = () => chargeAttempts(observer.requests, loaded.freeze.spending.prices);
  const mark = cache.mark();
  try {
    // The cache sits above the observer, so the observer sees upstream attempts only.
    const result = await prepare(
      directory,
      readConfig(directory),
      undefined,
      deps.credential,
      undefined,
      { cache, fetch: observer.fetch, capUsd },
    );
    return { result, failure: null, charge: charge(), ...usageSince(cache, mark) };
  } catch (error) {
    return {
      result: null,
      failure: error instanceof AppError ? error.code : 'PREPARE_FAILED',
      charge: charge(),
      ...usageSince(cache, mark),
    };
  }
}

async function prepareBaseline(
  directory: string,
  loaded: Loaded,
  reservation: number,
  proxy: PaidProxy | undefined,
) {
  const before = proxy?.attempts.length ?? 0;
  const mark = proxy?.cache.mark();
  const run = await spawn([loaded.config.baselineExecutable, 'prepare'], directory, proxy?.env);
  let result: unknown = null,
    failure: string | null = null;
  try {
    result = JSON.parse(run.stdout);
  } catch {
    failure = 'UNREADABLE_OUTPUT';
  }
  if (run.code !== 0) {
    const code = (result as { error?: { code?: unknown } } | null)?.error?.code;
    failure = typeof code === 'string' ? code : (failure ?? 'PREPARE_FAILED');
    result = null;
  }
  if (proxy)
    return {
      result,
      failure,
      charge: chargeAttempts(
        proxy.attempts.slice(before).map(capturedAttempt),
        loaded.freeze.spending.prices,
      ),
      ...usageSince(proxy.cache, mark!),
    };
  // The pinned executable does not expose usage: charge the full reservation.
  const charge: Charge = {
    knownUsd: 0,
    boundedUsd: reservation,
    unknownAttempts: 0,
    boundViolations: 0,
    attempts: 0,
  };
  return { result, failure, charge, calls: null, spentUsd: 0, unknownCostRequests: 0 };
}

/**
 * Prepare each system and project once. A failed attempt is recorded and
 * charged; the next attempt reuses the same root, up to the frozen limit. An
 * interrupted attempt (claim without evidence) is never retried.
 */
async function setup(
  loaded: Loaded,
  cap: SpendingCap,
  log: (line: string) => void,
  deps: FreshDeps,
  allowNewWork: boolean,
  guard: () => Promise<void>,
  paid: { cache: PaidCache; proxy?: PaidProxy; inputSources: Map<string, string> },
) {
  const evidence: SetupEvidence[] = [];
  const skipped = (loaded.skipped ??= new Map());
  await mkdir(join(loaded.config.storage, 'setup'), { recursive: true, mode: 0o700 });
  for (const system of ['baseline', 'proposal'] as const)
    for (const project of loaded.projects) {
      let prepared = false;
      // Pre-registered in the freeze: at most this many attempts per system and project.
      const attempts = loaded.freeze.execution.prepareAttempts;
      for (let attempt = 1; attempt <= attempts && !prepared; attempt++) {
        const path = join(
          loaded.config.storage,
          'setup',
          `${system}-${project.id}-${attempt}.json`,
        );
        if (await Bun.file(path).exists()) {
          const saved = (await Bun.file(path).json()) as SetupEvidence;
          for (const row of saved.skippedDocuments ?? [])
            skipped.set(`${row.project}/${row.source}`, row);
          cap.charge(chargeTotal(saved.charge));
          evidence.push(saved);
          prepared = saved.outcome === 'prepared';
          continue;
        }
        check(
          !(await Bun.file(`${path}.claim`).exists()),
          `Interrupted prepare: ${system}/${project.id} attempt ${attempt}; investigate, do not retry`,
        );
        check(allowNewWork, 'Observations exist but setup is incomplete; a rerun is not allowed');
        const reservation = prepareReservation(loaded, system, project.bytes);
        check(cap.admits(reservation), `Spending cap stops prepare: ${system}/${project.id}`);
        await guard();
        const claim = await open(`${path}.claim`, 'wx', 0o600);
        await claim.close();
        const directory =
          attempt === 1
            ? await createRoot(loaded, system, project.id)
            : root(loaded, system, project.id);
        const started = performance.now();
        const outcome =
          system === 'baseline'
            ? await prepareBaseline(directory, loaded, reservation, paid.proxy)
            : await prepareProposal(
                directory,
                loaded,
                deps,
                paid.cache,
                Math.max(0, cap.capUsd - cap.spentUsd),
              );
        cap.charge(chargeTotal(outcome.charge));
        // A document the provider rejected is removed from both systems, and the
        // next attempt runs without it; everything already embedded is cached.
        const rejected: SkippedDocument[] = [];
        if (outcome.failure !== null && system === 'baseline' && paid.proxy)
          for (const input of paid.proxy.rejected) {
            const key = paid.inputSources.get(input);
            if (!key?.startsWith(`${project.id}/`) || skipped.has(key)) continue;
            const row: SkippedDocument = {
              project: project.id,
              source: key.slice(project.id.length + 1),
              system,
              reason: 'provider_rejected',
              tokens: null,
            };
            skipped.set(key, row);
            rejected.push(row);
            await unlink(join(directory, row.source)).catch(() => {});
            log(`skip ${key}: the provider rejected one of its baseline inputs`);
          }
        const row: SetupEvidence = {
          version: 1,
          system,
          project: project.id,
          attempt,
          outcome: outcome.failure === null ? 'prepared' : 'failed',
          failure: outcome.failure,
          elapsedMs: performance.now() - started,
          result: outcome.result,
          snapshotSha256:
            outcome.failure === null
              ? hash(await Bun.file(join(directory, '.agent/memory-index/snapshot.json')).bytes())
              : null,
          charge: outcome.charge,
          chargeRule:
            system === 'baseline' && !paid.proxy
              ? 'Stock executable: frozen reservation charged in full'
              : system === 'baseline'
                ? 'Stock executable behind the caching proxy: billed cost from response usage, plus upper bounds for attempts without known cost'
                : 'Known billed cost plus upper bounds for attempts without known cost',
          calls: outcome.calls,
          spentUsd: outcome.spentUsd,
          unknownCostRequests: outcome.unknownCostRequests,
          ...(rejected.length ? { skippedDocuments: rejected } : {}),
        };
        await publishOnce(path, row);
        await unlink(`${path}.claim`);
        evidence.push(row);
        prepared = row.outcome === 'prepared';
        log(
          `prepare ${system}/${project.id} attempt ${attempt}: ${row.outcome}, billed ${row.spentUsd === undefined ? 'unknown' : `$${row.spentUsd.toFixed(6)}`} (cap charge $${chargeTotal(outcome.charge).toFixed(6)})`,
        );
      }
      check(prepared, `Prepare failed ${attempts} times: ${system}/${project.id}`);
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

/** What the caching proxy saw during one baseline search. */
export type BaselineLedger = {
  version: 1;
  unit: string;
  attempts: Attempt[];
  calls: CallCounts;
  spentUsd: number;
  unknownCostRequests: number;
};

export function freshCharge(
  loaded: Loaded,
  system: FreshSystem,
  observation: Observation | null,
  ledger?: BaselineLedger,
): Charge {
  const reservations = loaded.freeze.spending.reservations;
  const full = (usd: number): Charge => ({
    knownUsd: 0,
    boundedUsd: usd,
    unknownAttempts: 0,
    boundViolations: 0,
    attempts: 0,
  });
  if (system === 'baseline')
    return ledger
      ? chargeAttempts(ledger.attempts.map(capturedAttempt), loaded.freeze.spending.prices)
      : full(reservations.baselineSearchUsd);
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

async function identityFolders(storage: string) {
  const directory = join(storage, 'observations');
  if (!(await exists(directory))) return [];
  return (await readdir(directory)).filter((name) => /^[a-f0-9]{64}$/.test(name)).sort();
}
async function summaryFiles(storage: string) {
  if (!(await exists(storage))) return [];
  return (await readdir(storage)).filter((n) => /^observations-[a-f0-9]{64}\.json$/.test(n)).sort();
}

/** Untracked build outputs the product loads at run time; hashed into the run inputs. */
export const GENERATED_PATHS = [
  'dist/lock.node',
  'assets/tokenizers/qwen3-embedding/tokenizer.json',
  'assets/tokenizers/qwen3-embedding/tokenizer_config.json',
];

async function readPin(repository: string): Promise<ProductPin> {
  const ids = await spawn(
    ['git', 'rev-parse', ...PIN_KEYS.map((key) => `HEAD:${PIN_PATHS[key]}`)],
    repository,
  );
  const values = ids.stdout.trim().split('\n');
  check(ids.code === 0 && values.length === PIN_KEYS.length, 'Cannot read the product build');
  return Object.fromEntries(PIN_KEYS.map((key, i) => [key, values[i]!])) as ProductPin;
}

/**
 * The checked-out product must be exactly the pinned build, with a clean tree.
 * Returns what identifies it: the commit and the generated files it loads.
 */
async function checkProduct(loaded: Loaded) {
  const repository = loaded.config.repository;
  // No pathspec, and flags that override any status.showUntrackedFiles or
  // submodule setting: every tracked change and untracked, unignored file counts.
  const status = await spawn(
    ['git', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'],
    repository,
  );
  check(
    status.code === 0 && status.stdout === '',
    'Commit or remove all changes before a fresh run',
  );
  const pin = requireProductPin(loaded.freeze.systems.proposal.build);
  const current = await readPin(repository);
  check(
    PIN_KEYS.every((key) => current[key] === pin[key]),
    'The checked-out product differs from the pinned build',
  );
  const generated: Record<string, string> = {};
  for (const path of GENERATED_PATHS) {
    const file = Bun.file(join(repository, path));
    check(await file.exists(), `Missing generated product file: ${path}`);
    generated[path] = hash(await file.bytes());
  }
  const head = await spawn(['git', 'rev-parse', 'HEAD'], repository);
  check(head.code === 0, 'Cannot read HEAD');
  return { head: head.stdout.trim(), generated };
}

/** A measurement run records the product as it is: HEAD, uncommitted changes, generated files. */
async function describeProduct(loaded: Loaded) {
  const repository = loaded.config.repository;
  const status = await spawn(
    ['git', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'],
    repository,
  );
  const head = await spawn(['git', 'rev-parse', 'HEAD'], repository);
  check(status.code === 0 && head.code === 0, 'Cannot read the product checkout');
  const generated: Record<string, string> = {};
  for (const path of GENERATED_PATHS) {
    const file = Bun.file(join(repository, path));
    check(await file.exists(), `Missing generated product file: ${path}`);
    generated[path] = hash(await file.bytes());
  }
  return { head: head.stdout.trim(), dirty: hash(status.stdout), generated };
}

const stoppedPath = (loaded: Loaded) => join(loaded.config.storage, 'product-changed.json');

/**
 * The frozen prices cover only the frozen models. A frozen evaluation runs the
 * pinned build (checkProduct), which runs the frozen models unless a variant
 * replaces or turns off a stage; a measurement prices the models it runs
 * (listed prices for any the freeze lacks). Both keep the frozen embedding.
 */
export function checkModels(loaded: Loaded) {
  check(
    loaded.freeze.systems.proposal.embeddingModel === DEFAULT_MODEL,
    'The product uses models the freeze does not price',
  );
}

/**
 * The proposal's expansion and rerank models in this run; `null` is off. An
 * unset stage runs as the product does: in a frozen evaluation the pinned
 * build's frozen model; in a measurement the current product's (expansion only
 * when EXPANSION_ENABLED, or when the variant sets an effort).
 */
export function proposalModels(loaded: Loaded) {
  const variant = loaded.config.proposal ?? {};
  const frozen = loaded.freeze.systems.proposal;
  const measurement = loaded.config.mode === 'measurement';
  const productExpansion =
    variant.expansionEffort !== undefined || EXPANSION_ENABLED ? EXPANSION_MODEL : null;
  return {
    expansion:
      variant.expansionModel !== undefined
        ? variant.expansionModel
        : measurement
          ? productExpansion
          : frozen.expansionModel,
    rerank:
      variant.rerankModel !== undefined
        ? variant.rerankModel
        : measurement
          ? DEFAULT_RERANK_MODEL
          : frozen.rerankModel,
  };
}

/** Dependencies must install from the pinned lockfile without change. */
async function checkInstall(loaded: Loaded) {
  const run = await spawn(
    [loaded.config.bun, 'install', '--frozen-lockfile', '--dry-run'],
    loaded.config.repository,
  );
  check(run.code === 0, 'The pinned lockfile does not install without change');
  // Drop the timing line so a resumed run keeps the same identity.
  return {
    command: 'bun install --frozen-lockfile --dry-run',
    exitCode: run.code,
    output: run.stdout.split('\n').filter((line) => line.trim() && !/^\[[\d.]+m?s\]/.test(line)),
  };
}

/** Per question: baseline, then proposal. Each unit runs at most once. */
export async function runFresh(
  loaded: Loaded,
  log: (line: string) => void = console.error,
  deps: FreshDeps = defaultDeps(),
) {
  // Before any paid call: pinned product, clean tree, one run identity, a
  // preflight estimate within the cap, and prices no higher than the frozen
  // values the bounds use. A measurement run records the product instead of
  // requiring the pin.
  check(
    !(await Bun.file(stoppedPath(loaded)).exists()),
    'The product changed during an earlier run in this storage; it cannot be resumed',
  );
  const measurement = loaded.config.mode === 'measurement';
  const describe = () => (measurement ? describeProduct(loaded) : checkProduct(loaded));
  const product = await describe();
  checkModels(loaded);
  // Code can change while the run is going: check again before every paid
  // unit and before the summary. Any change stops the run without a summary.
  const guard = async () => {
    let now: Awaited<ReturnType<typeof describe>>;
    let reason: string | null = null;
    try {
      now = await describe();
      if (serialize(now) !== serialize(product)) reason = 'Build or generated files differ';
    } catch (error) {
      reason = (error as Error).message;
    }
    if (reason === null) return;
    // A durable marker: this storage can never produce a summary afterwards.
    await publishOnce(stoppedPath(loaded), { version: 1, reason, at: new Date().toISOString() });
    throw new Error(`The product changed during the run: ${reason}`);
  };
  const install = await checkInstall(loaded);
  const existing = await identityFolders(loaded.config.storage);
  check(existing.length <= 1, 'Storage holds more than one run identity; a rerun is not allowed');
  const cap = new SpendingCap(loaded.config.capUsd ?? loaded.freeze.spending.capUsd);
  const variant = loaded.config.proposal;
  const models = proposalModels(loaded);
  if (measurement) {
    // A model the freeze does not price (a variant, or the product's own after
    // a model change) gets today's listed price (a free public lookup) as its
    // bound; nothing paid has happened yet.
    const prices = structuredClone(loaded.freeze.spending.prices);
    const missing = {
      embedding: [],
      chat: models.expansion && !prices.chat[models.expansion] ? [models.expansion] : [],
      rerank: models.rerank && !prices.rerank[models.rerank] ? [models.rerank] : [],
    };
    if (missing.chat.length || missing.rerank.length) {
      const listed = await currentPrices(missing, deps.request);
      Object.assign(prices.chat, listed.chat);
      Object.assign(prices.rerank, listed.rerank);
    }
    loaded.freeze = { ...loaded.freeze, spending: { ...loaded.freeze.spending, prices } };
    log(
      `models: expansion ${models.expansion ?? 'off'}${variant?.expansionEffort ? ` (effort ${variant.expansionEffort})` : ''}, rerank ${models.rerank ?? 'off'}`,
    );
  }
  const frozen = loaded.freeze.spending.prices;
  const cache = new PaidCache(loaded.config.cache ?? null);
  const systems = loaded.freeze.systems;
  // Offline: no network call of any kind happens before this check passes.
  const plan = await preflight({
    projects: loaded.projects.map((p) => p.id),
    questions: loaded.questions,
    sources: loaded.sources,
    corpusRoot: loaded.config.corpusRoot,
    baselineSource: loaded.config.baselineSource,
    cache,
    prices: frozen,
    models: {
      baseline: systems.baseline.embeddingModel,
      proposal: systems.proposal.embeddingModel,
      expansion: models.expansion,
      rerank: models.rerank,
    },
  });
  loaded.skipped = new Map(
    plan.report.skippedDocuments.map((row) => [`${row.project}/${row.source}`, row]),
  );
  for (const row of plan.report.skippedDocuments)
    log(`skip ${row.project}/${row.source}: a ${row.system} input has ${row.tokens} tokens`);
  const { prepare: planned, search: searches } = plan.report;
  const uncached = (row: { inputs: number; cachedInputs: number }) =>
    `${row.inputs - row.cachedInputs}/${row.inputs}`;
  log(
    `preflight: uncached prepare inputs baseline ${uncached(planned.baseline)} ($${planned.baseline.usd.toFixed(6)}), proposal ${uncached(planned.proposal)} ($${planned.proposal.usd.toFixed(6)}); searches baseline $${searches.baseline.usd.toFixed(6)}, proposal $${searches.proposal.usd.toFixed(6)}; estimated $${plan.report.estimatedUsd.toFixed(6)} of the $${cap.capUsd} cap`,
  );
  check(
    plan.report.estimatedUsd <= cap.capUsd,
    `Preflight estimate $${plan.report.estimatedUsd.toFixed(6)} exceeds the $${cap.capUsd} cap; nothing was spent`,
  );
  const inUse = pricedModels(loaded);
  const increases = priceIncreases(frozen, await currentPrices(inUse, deps.request), inUse);
  check(!increases.length, `Prices rose above frozen values: ${increases.join(', ')}`);
  let proxy: PaidProxy | undefined;
  let proxyDirectory: string | undefined;
  if (loaded.config.cache) {
    proxyDirectory = await mkdtemp(join(tmpdir(), 'iglo-eval-proxy-'));
    proxy = await startPaidProxy({
      cacheDirectory: loaded.config.cache,
      directory: proxyDirectory,
      upstream: deps.request,
    });
  }
  // The provider's own bill for this invocation: the key's usage before and
  // after. It also counts attempts no response reported, and any other use of
  // the key meanwhile.
  const keyBefore = await readKeyUsage(deps.request, deps.credential);
  log(`billing: key usage before $${keyBefore.usageUsd.toFixed(6)}`);
  let reportedUsd: number | null = null;
  try {
    const result = await runUnits();
    reportedUsd = result.costs.spentUsd;
    return result;
  } finally {
    await proxy?.stop();
    if (proxyDirectory) await rm(proxyDirectory, { recursive: true, force: true });
    await recordBilling(loaded, log, deps, keyBefore, reportedUsd);
  }

  async function runUnits() {
    const setupEvidence = await setup(loaded, cap, log, deps, existing.length === 0, guard, {
      cache,
      proxy,
      inputSources: plan.baselineSources,
    });
    const inputs = {
      version: 1,
      hashes: loaded.hashes,
      repositoryHead: product.head,
      productPin: loaded.freeze.systems.proposal.build,
      generated: product.generated,
      install,
      baselineExecutableSha256: loaded.config.baselineExecutableSha256,
      runnerBun: Bun.version,
      observerBun: {
        version: (
          await spawn([loaded.config.bun, '--version'], loaded.config.repository)
        ).stdout.trim(),
        sha256: hash(await Bun.file(loaded.config.bun).bytes()),
      },
      setup: hash(serialize(setupEvidence)),
      mode: loaded.config.mode ?? 'frozen',
      paidCache: Boolean(loaded.config.cache),
      skippedDocuments: [...(loaded.skipped?.keys() ?? [])].sort(),
      ...(variant ? { proposalVariant: models } : {}),
    };
    const outputs = join(loaded.config.storage, 'observations');
    const identity = hash(serialize(inputs));
    check(
      existing.length === 0 || existing[0] === identity,
      'Storage holds another run identity; a rerun is not allowed',
    );
    const summaries = await summaryFiles(loaded.config.storage);
    check(
      summaries.every((name) => name === `observations-${identity}.json`),
      'Storage holds another run summary; a rerun is not allowed',
    );
    const directory = join(outputs, identity);
    // Rebuild the ledger from durable files so a resumed run charges past work.
    const records = new Map<string, UnitRecord>();
    if (await exists(directory))
      for (const name of (await readdir(directory)).sort()) {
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
    // The caching proxy's per-unit ledger: the baseline's billed calls.
    const ledgerDirectory = join(loaded.config.storage, 'ledger', identity);
    const ledgers = new Map<string, BaselineLedger>();
    if (await exists(ledgerDirectory))
      for (const name of await readdir(ledgerDirectory)) {
        const match = /^(baseline-[a-z][0-9]{2})\.json$/.exec(name);
        if (match)
          ledgers.set(match[1]!, (await Bun.file(join(ledgerDirectory, name)).json()) as never);
      }
    const chargeOf = (unit: string, observation: Observation | null) =>
      freshCharge(loaded, unit.split('-')[0] as FreshSystem, observation, ledgers.get(unit));
    for (const [unit, record] of records)
      cap.charge(chargeTotal(chargeOf(unit, record.observation)));
    // Second preflight, now that the indexes exist: a search whose every call
    // the cache answers (dry run) costs nothing; the rest keep their estimate.
    let pendingUsd = 0;
    for (const question of loaded.questions)
      for (const system of ['baseline', 'proposal'] as const) {
        if (records.has(unitName(system, question.id))) continue;
        const estimate = plan.searchUsd.get(question.id)![system];
        if (
          system === 'proposal' &&
          estimate > 0 &&
          loaded.config.cache &&
          (await searchDryRun(
            root(loaded, 'proposal', question.project),
            question.question,
            loaded.config.cache,
            variant,
          ))
        )
          continue;
        pendingUsd += estimate;
      }
    log(
      `preflight: searches estimated $${pendingUsd.toFixed(6)} after setup (estimate); cap charge so far $${cap.spentUsd.toFixed(6)}`,
    );
    check(
      cap.spentUsd + pendingUsd <= cap.capUsd,
      `Search estimate $${pendingUsd.toFixed(6)} exceeds the remaining cap; no search was run`,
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
        await guard();
        const env =
          system === 'baseline'
            ? environment(proxy?.env)
            : environment({
                ...(loaded.config.cache
                  ? { IGLO_MEMORY_CACHE_DIR: loaded.config.cache }
                  : { IGLO_MEMORY_CACHE: 'off' }),
                ...variantEnvironment(variant),
              });
        const before = proxy?.attempts.length ?? 0;
        const mark = proxy?.cache.mark();
        let observation: Observation | null = null;
        try {
          observation = await runUnit(outputs, inputs, unit, (id) =>
            capture(command, cwd, id, unit, loaded.freeze.execution.timeoutMs, env),
          );
        } catch (error) {
          // A held claim means an earlier runner died mid-unit: never repeat it.
          if ((error as { code?: string }).code !== 'EEXIST') throw error;
        }
        if (observation && system === 'baseline' && proxy) {
          const ledger: BaselineLedger = {
            version: 1,
            unit,
            attempts: proxy.attempts.slice(before),
            ...(usageSince(proxy.cache, mark!) as Omit<
              BaselineLedger,
              'version' | 'unit' | 'attempts'
            >),
          };
          await mkdir(ledgerDirectory, { recursive: true, mode: 0o700 });
          await publishOnce(join(ledgerDirectory, `${unit}.json`), ledger);
          ledgers.set(unit, ledger);
        }
        records.set(unit, { observation, kind: observation ? 'actual' : 'interrupted' });
        const charge = chargeOf(unit, observation);
        cap.charge(chargeTotal(charge));
        const billed =
          system === 'baseline'
            ? ledgers.get(unit)?.spentUsd
            : observedUsage(observation)?.spentUsd;
        log(
          `${unit}: ${observation ? `exit ${observation.exitCode}` : 'interrupted'}, billed ${billed === undefined ? 'unknown' : `$${billed.toFixed(6)}`} (cap charge $${chargeTotal(charge).toFixed(6)}, cap total $${cap.spentUsd.toFixed(6)})`,
        );
      }
    const observations: FreshObservation[] = [];
    const costs: CostRow[] = setupEvidence
      .filter((row) => row.calls !== undefined)
      .map((row) => ({
        system: row.system,
        phase: 'prepare',
        calls: row.calls ?? null,
        spentUsd: row.spentUsd ?? 0,
        unknownCostRequests: row.unknownCostRequests ?? 0,
      }));
    const searchCost = (
      system: FreshSystem,
      unit: string,
      observation: Observation | null,
    ): CostRow => {
      const row = {
        system,
        phase: 'search' as const,
        calls: null,
        spentUsd: 0,
        unknownCostRequests: 0,
      };
      if (system === 'baseline') {
        const ledger = ledgers.get(unit);
        return ledger ? { ...row, ...ledger, system } : row;
      }
      const usage = observedUsage(observation);
      return usage ? { ...row, ...usage } : row;
    };
    // Canonical order (setup, then label order) keeps the recorded total stable.
    let chargedUsd = setupEvidence.reduce((n, row) => n + chargeTotal(row.charge), 0);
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
        const unit = unitName(system, question.id);
        chargedUsd += chargeTotal(chargeOf(unit, record.observation));
        costs.push(searchCost(system, unit, record.observation));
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
          charge: record.observation ? chargeOf(unit, record.observation) : null,
        });
      }
    const summary = {
      version: 1,
      identity,
      inputs,
      setup: setupEvidence,
      spending: { capUsd: cap.capUsd, chargedUsd, stopped },
      preflight: plan.report,
      costs: costBreakdown(costs),
      observations,
    };
    const path = join(loaded.config.storage, `observations-${identity}.json`);
    await guard();
    if (await Bun.file(path).exists())
      check((await Bun.file(path).text()) === serialize(summary), 'Observation summary differs');
    else await publishOnce(path, summary);
    return { path, identity, spending: summary.spending, costs: summary.costs };
  }
}

/** The proposal observer's metered usage (billed `usage.cost` per call type), if readable. */
function observedUsage(observation: Observation | null) {
  try {
    const usage = object(object(JSON.parse(observation!.stdout)).usage);
    check(typeof usage.spentUsd === 'number', 'No usage');
    return {
      calls: usage.calls as CallCounts,
      spentUsd: usage.spentUsd as number,
      unknownCostRequests: usage.unknownCostRequests as number,
    };
  } catch {
    return undefined;
  }
}

export const pricedModels = (loaded: Loaded) => {
  const { expansion, rerank } = proposalModels(loaded);
  return {
    embedding: [
      loaded.freeze.systems.baseline.embeddingModel,
      loaded.freeze.systems.proposal.embeddingModel,
    ],
    chat: expansion ? [expansion] : [],
    rerank: rerank ? [rerank] : [],
  };
};

/**
 * Reads the key's usage after an invocation and publishes both readings with
 * the billed cost the responses reported. The key never leaves `readKeyUsage`.
 * A failed reading is logged, never thrown over the run's own outcome.
 */
async function recordBilling(
  loaded: Loaded,
  log: (line: string) => void,
  deps: FreshDeps,
  before: KeyUsage,
  reportedUsd: number | null,
) {
  let after: KeyUsage;
  try {
    after = await readKeyUsage(deps.request, deps.credential);
  } catch (error) {
    log(`billing: key usage after could not be read: ${(error as Error).message}`);
    return;
  }
  const deltaUsd = keyDelta(before, after);
  const record = {
    version: 1,
    keyBefore: before,
    keyAfter: after,
    keyDeltaUsd: deltaUsd,
    reportedUsd,
    rule: 'keyDeltaUsd is the provider-billed change in the key usage over this invocation, including attempts no response reported and any other use of the key meanwhile. reportedUsd sums the usage.cost of every response in the summary (null when the run did not finish).',
  };
  log(
    `billing: key usage after $${after.usageUsd.toFixed(6)}; billed delta $${deltaUsd.toFixed(6)}; responses reported ${reportedUsd === null ? 'n/a' : `$${reportedUsd.toFixed(6)}`}`,
  );
  const directory = join(loaded.config.storage, 'billing');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await publishOnce(join(directory, `${before.at.replaceAll(':', '-')}.json`), record);
}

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

/**
 * The only freeze change allowed after review: record the measured product
 * build (HEAD) in the freeze, then rebind the freeze digest in the contract
 * and the freeze document. Commit the result as one "pin product" commit.
 */
export async function pinProduct(
  repository = resolve(dirname(import.meta.path), '../..'),
  evaluation: Evaluation = 'retrieval-v2-fresh',
) {
  const profile = PROFILES[evaluation];
  check(profile, `Unknown evaluation: ${evaluation}`);
  const freezePath = join(repository, profile.freeze);
  const contractPath = join(repository, 'scripts/retrieval-eval/fresh-contract.ts');
  const docPath = join(repository, profile.document);
  const before = hash(await Bun.file(freezePath).bytes());
  check(before === profile.freezeSha256, 'Freeze differs from the reviewed digest');
  const freeze = validateFreshFreeze(await Bun.file(freezePath).json(), profile);
  check(
    Object.values(freeze.systems.proposal.build).every((id) => id === null),
    'The product is already pinned',
  );
  freeze.systems.proposal.build = await readPin(repository);
  validateFreshFreeze(freeze, profile);
  await Bun.write(freezePath, JSON.stringify(freeze, null, 2) + '\n');
  const format = await spawn(
    [join(repository, 'node_modules/.bin/oxfmt'), '--write', freezePath],
    repository,
  );
  check(format.code === 0, 'Formatting the freeze failed');
  const after = hash(await Bun.file(freezePath).bytes());
  for (const path of [contractPath, docPath]) {
    const text = await Bun.file(path).text();
    check(text.split(before).length === 2, `Expected one freeze digest in ${path}`);
    await Bun.write(path, text.replace(before, after));
  }
  return { status: 'PINNED', build: freeze.systems.proposal.build, freezeSha256: after };
}

export async function main(args: string[]) {
  const [command, configPath, reviewPath] = args;
  if (command === 'pin' && args.length <= 2)
    return pinProduct(undefined, (configPath ?? 'retrieval-v2-fresh') as Evaluation);
  check(
    (command === 'run' || command === 'packet' || command === 'score') && configPath,
    'Usage: bun scripts/retrieval-eval/fresh-run.ts pin [EVALUATION] | run|packet|score CONFIG.json [REVIEW.json]',
  );
  const loaded = await loadFresh(parseFreshConfig(await Bun.file(configPath).json()));
  if (command === 'run') return runFresh(loaded);
  // Packet and score accept only storage with exactly one run identity.
  const folders = await identityFolders(loaded.config.storage);
  const summaries = await summaryFiles(loaded.config.storage);
  check(
    folders.length === 1 &&
      summaries.length === 1 &&
      !(await Bun.file(stoppedPath(loaded)).exists()) &&
      summaries[0] === `observations-${folders[0]}.json`,
    'Expected exactly one run identity and its summary',
  );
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
    (summary.setup as SetupEvidence[]).map((row) => row.charge),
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
