import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { chunkSource, sha256 } from '@/src/chunks';
import { prepare } from '@/src/prepare';
import { search } from '@/src/search';
import { scoreLexical } from '@/src/lexical';
import { resolveWorktree } from '@/src/repository';
import { DEFAULT_MODEL, readConfig } from '@/src/config';
import { buildIndex } from '@/src/build-index';

const dimensions = Number(process.argv[2] ?? 4096);
const runs = Number(process.argv[3] ?? 5);
if (process.env.IGLO_BENCH_LEXICAL) {
  // The lexical leg alone on a synthetic vocabulary, for the trigram fallback:
  // query words that no vocabulary word or stem finds. Each sample scores a
  // freshly parsed index, as search() does on every call.
  const size = Number(process.env.IGLO_BENCH_LEXICAL);
  const unmatchedWords = Number(process.env.IGLO_BENCH_UNMATCHED ?? 1);
  let seed = 1;
  const random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  const letters = 'abcdefghijklmnoprstuwyząćęłńóśźż';
  const word = (length: number) =>
    Array.from({ length }, () => letters[Math.floor(random() * letters.length)]).join('');
  const terms: Record<string, { df: number; postings: [string, number][] }> = {};
  const lengths: Record<string, number> = {};
  for (let i = 0; i < 1000; i++) lengths['p' + i] = 50;
  for (let count = 0; count < size;) {
    const term = word(4 + Math.floor(random() * 10));
    if (terms[term]) continue;
    terms[term] = { df: 1, postings: [['p' + Math.floor(random() * 1000), 1]] };
    count++;
  }
  const field = { totalLength: 50000, lengths, terms };
  const empty = { totalLength: 0, lengths: {}, terms: {} };
  const json = JSON.stringify({
    profile: 'identifier-bm25-v1',
    count: 1000,
    fields: { body: field, headings: empty, path: empty },
  });
  const query = Array.from({ length: unmatchedWords }, () => word(9)).join(' ');
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const index = JSON.parse(json);
    const started = performance.now();
    scoreLexical(index, query);
    samples.push(performance.now() - started);
  }
  console.log(
    JSON.stringify({
      bun: Bun.version,
      vocabulary: size,
      unmatchedWords,
      samplesMs: samples.map((ms) => Math.round(ms * 10) / 10),
      maxMs: Math.max(...samples),
      peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    }),
  );
  process.exit(0);
}
// A synthetic corpus shaped like real notes: nested folders with long Polish
// names, documents of several sections with paragraphs, lists and tables, so
// that passages, list items and long context prefixes all occur. It is prepared
// by the real `prepare` with deterministic stand-in vectors (no network).
const passagesWanted = Number(process.env.IGLO_BENCH_PASSAGES ?? 10000);
let seed = 7;
const random = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 4294967296;
};
const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
const WORDS = (
  'księgowość faktura umowa klient projekt wdrożenie serwer kopia zapasowa hasło dostęp ' +
  'spotkanie zespół budżet podatek przelew raport miesięczny kwartalny roczny proces ' +
  'decyzja zasada wyjątek termin płatność dostawca narzędzie konfiguracja wersja wydanie ' +
  'migracja baza danych domena certyfikat poczta kalendarz zadanie priorytet ryzyko ' +
  'refresh token rotation session cookie deploy pipeline cache index vector release'
).split(' ');
const sentence = (min: number, max: number) => {
  const words = Array.from({ length: min + Math.floor(random() * (max - min)) }, () => pick(WORDS));
  const text = words.join(' ');
  return text[0]!.toUpperCase() + text.slice(1) + '.';
};
const heading = () => sentence(3, 9).slice(0, -1);
function documentText() {
  const parts = ['# ' + heading(), '', sentence(10, 30), ''];
  const sections = 3 + Math.floor(random() * 4);
  for (let i = 0; i < sections; i++) {
    parts.push('## ' + heading(), '', sentence(15, 60), '');
    const shape = random();
    if (shape < 0.45) {
      const items = 3 + Math.floor(random() * 6);
      for (let j = 0; j < items; j++) parts.push('- ' + sentence(5, 20));
      parts.push('');
    } else if (shape < 0.55) {
      parts.push('| Pole | Wartość | Uwagi |', '| --- | --- | --- |');
      const rows = 3 + Math.floor(random() * 3);
      for (let j = 0; j < rows; j++)
        parts.push(`| ${pick(WORDS)} | ${pick(WORDS)} ${j} | ${sentence(3, 8)} |`);
      parts.push('');
    }
    if (random() < 0.3) parts.push('### ' + heading(), '', sentence(10, 40), '');
  }
  return parts.join('\n');
}
/** A deterministic stand-in vector per embedded input. */
function vectorFor(input: string, size: number) {
  let state = Number.parseInt(sha256(input).slice(0, 8), 16) | 1;
  return Array.from({ length: size }, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return Math.fround((state >>> 0) / 4294967296 - 0.5);
  });
}
const kept = process.env.IGLO_BENCH_FIXTURE;
// Another build of the benchmark CLI, to compare against (default: this checkout's).
const binary = resolve(process.env.IGLO_BENCH_BINARY ?? 'dist/benchmark-cli');
const root = kept ? resolve(kept) : mkdtempSync(join(tmpdir(), 'iglo-benchmark-'));
// A throwaway cache folder turns the derived index cache on (src/index-cache.ts);
// the CLI's paid-call cache then lives there too, never in the user's.
const cacheFolder = process.env.IGLO_BENCH_INDEX_CACHE
  ? resolve(process.env.IGLO_BENCH_INDEX_CACHE)
  : undefined;
const config = {
  project: 'benchmark',
  embedding: { model: dimensions === 4096 ? DEFAULT_MODEL : 'fixture-model' },
};
const vector = vectorFor('query', dimensions);
try {
  if (!existsSync(join(root, '.agent/memory-vectors'))) {
    mkdirSync(join(root, '.git/objects'), { recursive: true });
    mkdirSync(join(root, '.git/refs'), { recursive: true });
    await Bun.write(join(root, '.git/HEAD'), 'ref: refs/heads/main\n');
    await Bun.write(join(root, '.agent/memory.json'), JSON.stringify(config));
    const areas = Array.from({ length: 12 }, () =>
      heading().toLowerCase().replaceAll(' ', '-').slice(0, 60),
    );
    let passages = 0;
    for (let i = 0; passages < passagesWanted; i++) {
      const source = `.agent/knowledge/${pick(areas)}/${pick(areas)}/notatka-${i}.md`;
      const text = documentText();
      passages += chunkSource(config.project, source, text, config.embedding.model).chunks.length;
      await Bun.write(join(root, source), text);
    }
    const discovered = resolveWorktree(root);
    await prepare(
      discovered,
      readConfig(discovered),
      async (inputs) => inputs.map((input) => vectorFor(input, dimensions)),
      () => 'fixture',
    );
  }
  // The corpus's counts, as search builds its index; the store's size on disk.
  const snapshot = buildIndex(root, readConfig(root)).index;
  const indexBytes = Number(
    Bun.spawnSync(['du', '-sb', join(root, '.agent/memory-vectors')])
      .stdout.toString()
      .split('\t')[0],
  );
  const samples: number[] = [];
  const stages: Record<string, number[]>[] = [];
  let peakRssKb = 0;
  for (let i = 0; i < runs; i++) {
    if (process.env.IGLO_BENCH_COLD === '1') {
      const targets = [root];
      if (process.env.IGLO_BENCH_CLI === '1') targets.push(binary);
      if (cacheFolder && existsSync(cacheFolder)) targets.push(cacheFolder);
      const cold = Bun.spawnSync([
        'python3',
        '-c',
        'import os,sys\ndef drop(p):\n fd=os.open(p,os.O_RDONLY);os.fsync(fd);os.posix_fadvise(fd,0,0,os.POSIX_FADV_DONTNEED);os.close(fd)\nfor t in sys.argv[1:]:\n if os.path.isfile(t): drop(t); continue\n for r,ds,fs in os.walk(t):\n  for f in fs: drop(os.path.join(r,f))',
        ...targets,
      ]);
      if (cold.exitCode !== 0) throw new Error('Cache eviction failed');
    }
    const started = performance.now();
    let result: { results: unknown[] };
    if (process.env.IGLO_BENCH_CLI === '1') {
      const child = Bun.spawnSync([binary, 'search', 'refresh token'], {
        cwd: root,
        env: {
          ...process.env,
          OPENROUTER_API_KEY: 'dummy-benchmark',
          // Stub responses must never reach the user's paid-call cache.
          ...(cacheFolder ? { IGLO_MEMORY_CACHE_DIR: cacheFolder } : { IGLO_MEMORY_CACHE: 'off' }),
          IGLO_MEMORY_TIMINGS: '1',
          IGLO_BENCH_DIMENSIONS: String(dimensions),
          PATH: '/nonexistent',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (child.exitCode !== 0)
        throw new Error('Benchmark CLI failed: ' + child.stdout.toString().slice(0, 500));
      result = JSON.parse(child.stdout.toString());
      peakRssKb = Math.max(peakRssKb, Math.round(Number(child.resourceUsage.maxRSS) / 1024));
      const report = JSON.parse(child.stderr.toString().trim().split('\n').at(-1)!) as {
        timings: { stage: string; ms: number }[];
      };
      const sample: Record<string, number[]> = {};
      for (const { stage, ms } of report.timings) (sample[stage] ??= []).push(ms);
      stages.push(sample);
    } else {
      const discovered = resolveWorktree(root);
      const loaded = readConfig(discovered);
      result = await search(
        discovered,
        loaded,
        'refresh token',
        async () => [vector],
        () => 'fixture',
        {
          expansion: async () => ({ lex: [], vec: [], hyde: [] }),
          reranking: async (_query, documents) =>
            documents.map((_, index) => ({ index, score: 1 })),
          minimumScore: 0,
          abstention: null,
          judging: null,
          indexCache: cacheFolder ? join(cacheFolder, 'index') : null,
        },
      );
    }
    JSON.stringify(result);
    samples.push(performance.now() - started);
    if (result.results.length !== 8) throw new Error('Unexpected results');
  }
  const quantile = (values: number[], q: number) => {
    const sorted = values.toSorted((a, b) => a - b);
    return (
      Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! * 10) / 10
    );
  };
  const stageNames = [...new Set(stages.flatMap((sample) => Object.keys(sample)))];
  console.log(
    JSON.stringify(
      {
        cpu: cpus()[0]?.model,
        cores: cpus().length,
        ramBytes: totalmem(),
        os: platform() + ' ' + release(),
        bun: Bun.version,
        dimensions,
        model: config.embedding.model,
        documents: snapshot.documents,
        passages: snapshot.chunks.length,
        items: snapshot.items.length,
        indexBytes,
        mode: process.env.IGLO_BENCH_COLD === '1' ? 'fadvise-cold' : 'warm',
        indexCache: cacheFolder !== undefined,
        providerDelayMs: {
          embedding: Number(process.env.IGLO_BENCH_EMBEDDING_MS ?? 0),
          rerank: Number(process.env.IGLO_BENCH_RERANK_MS ?? 0),
        },
        samplesMs: samples.map((ms) => Math.round(ms * 10) / 10),
        p50Ms: quantile(samples, 0.5),
        p95Ms: quantile(samples, 0.95),
        maxMs: Math.max(...samples),
        ...(stages.length && {
          peakRssKb,
          stageMedianMs: Object.fromEntries(
            stageNames.map((name) => [
              name,
              quantile(
                stages.map((sample) => (sample[name] ?? [0]).reduce((a, b) => a + b, 0)),
                0.5,
              ),
            ]),
          ),
        }),
        scope:
          process.env.IGLO_BENCH_CLI === '1'
            ? 'compiled production CLI with controlled fetch responses for embedding, expansion and rerank, delayed by providerDelayMs; includes process startup, request/response serialization, discovery/config/load/validate/fusion/output'
            : 'in-process search() with stubbed embedding, expansion and rerank; local discovery/config/lock/load/validate/fusion/excerpt/serialization; excludes process startup and HTTP transport',
      },
      null,
      2,
    ),
  );
} finally {
  if (!kept) rmSync(root, { recursive: true, force: true });
}
