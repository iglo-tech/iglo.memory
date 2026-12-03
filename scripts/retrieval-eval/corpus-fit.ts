// Offline preflight: both systems can embed a materialized corpus without a provider
// rejecting an input. No network, no credentials, no paid call.
//
//   bun scripts/retrieval-eval/corpus-fit.ts CORPUS_ROOT BASELINE_SOURCE
//
// BASELINE_SOURCE is a checkout of the baseline commit. Its own chunker builds the
// exact inputs its prepare sends; cl100k counts them as text-embedding-3-small does.
import { formattedInput, scanSources } from '@/src/chunks';
import { budgetFor } from '@/src/token-budget';

/** text-embedding-3-small: tokens per input, and per request summed over inputs. */
export const BASELINE_INPUT_TOKENS = 8191;
export const BASELINE_REQUEST_TOKENS = 300_000;
/** The baseline prepare sends 64 inputs per request, in chunk order. */
export const BASELINE_BATCH = 64;
export const PROJECTS = ['iglo', 'uv', 'fastify'] as const;

export type BaselineFit = {
  project: string;
  inputs: number;
  maxInputTokens: number;
  maxRequestTokens: number;
  oversized: { input: string; tokens: number }[];
  ok: boolean;
};

/** Checks the baseline's formatted inputs, in the order its prepare batches them. */
export function baselineFit(
  project: string,
  inputs: string[],
  count = budgetFor('openai/text-embedding-3-small').count,
): BaselineFit {
  const tokens = inputs.map((input) => count(input));
  const oversized = inputs.flatMap((input, i) =>
    tokens[i]! > BASELINE_INPUT_TOKENS
      ? [{ input: input.split('\n').slice(0, 3).join(' | '), tokens: tokens[i]! }]
      : [],
  );
  let maxRequestTokens = 0;
  for (let i = 0; i < tokens.length; i += BASELINE_BATCH)
    maxRequestTokens = Math.max(
      maxRequestTokens,
      tokens.slice(i, i + BASELINE_BATCH).reduce((sum, n) => sum + n, 0),
    );
  return {
    project,
    inputs: inputs.length,
    maxInputTokens: Math.max(0, ...tokens),
    maxRequestTokens,
    oversized,
    ok: !oversized.length && maxRequestTokens <= BASELINE_REQUEST_TOKENS,
  };
}

export type ProposalFit = {
  project: string;
  documents: number;
  inputs: number;
  batches: number;
  maxInputTokens: number;
  ok: boolean;
};

/** Runs the product's own chunker and batcher, as its prepare does, without embedding. */
export function proposalFit(root: string, project: string): ProposalFit {
  const budget = budgetFor();
  const sources = scanSources(root, project);
  const unique = new Map(sources.chunks.map((chunk) => [chunk.chunkHash, chunk]));
  const inputs = [...new Set([...unique.values()].map((chunk) => formattedInput(project, chunk)))];
  const batches = budget.batches(inputs);
  const maxInputTokens = Math.max(0, ...inputs.map((input) => budget.count(input)));
  return {
    project,
    documents: sources.documents,
    inputs: inputs.length,
    batches: batches.length,
    maxInputTokens,
    ok:
      batches.flat().length === inputs.length &&
      batches.every((batch) => batch.length >= 1 && batch.length <= 32) &&
      maxInputTokens <= 8192,
  };
}

// The baseline is a separate checkout with its own `@/` root, so its chunker runs in
// its own process. It prints each formatted input its prepare would send, with
// the source path it came from.
const BASELINE_INPUTS = `
import { formattedInput, scanSources } from '@/src/chunks';
const [root, project] = Bun.argv.slice(-2);
const unique = new Map(scanSources(root, project).chunks.map((c) => [c.chunkHash, c]));
process.stdout.write(JSON.stringify([...unique.values()].map((c) => [c.source, formattedInput(project, c)])));
`;

export type SourcedInput = { source: string; input: string };
async function baselineInputs(source: string, root: string, project: string): Promise<string[]> {
  return (await baselineSourcedInputs(source, root, project)).map((item) => item.input);
}
/** The inputs the baseline checkout's own chunker builds for `root`, in prepare order. */
export async function baselineSourcedInputs(
  source: string,
  root: string,
  project: string,
): Promise<SourcedInput[]> {
  const run = Bun.spawn([process.execPath, '-e', BASELINE_INPUTS, root, project], {
    cwd: source,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  if (code !== 0) throw new Error(`Baseline chunker failed for ${project}: ${stderr.trim()}`);
  return (JSON.parse(stdout) as [string, string][]).map(([path, input]) => ({
    source: path,
    input,
  }));
}

if (import.meta.main) {
  const [corpusRoot, baselineSource] = Bun.argv.slice(2);
  if (!corpusRoot || !baselineSource || Bun.argv.length !== 4) {
    process.stderr.write('Usage: bun corpus-fit.ts CORPUS_ROOT BASELINE_SOURCE\n');
    process.exit(2);
  }
  const baseline: BaselineFit[] = [];
  const proposal: ProposalFit[] = [];
  for (const project of PROJECTS) {
    const root = `${corpusRoot}/${project}`;
    baseline.push(baselineFit(project, await baselineInputs(baselineSource, root, project)));
    proposal.push(proposalFit(root, project));
  }
  const ok = baseline.every((r) => r.ok) && proposal.every((r) => r.ok);
  process.stdout.write(
    JSON.stringify({ status: ok ? 'FITS' : 'DOES_NOT_FIT', baseline, proposal }, null, 2) + '\n',
  );
  process.exitCode = ok ? 0 : 1;
}
