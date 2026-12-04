import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { chunkSource, sha256 } from '@/src/chunks';
import { profileFor, vectorBytes, vectorName, type Snapshot } from '@/src/store';
import { search } from '@/src/search';
import { buildLexical, scoreLexical } from '@/src/lexical';
import { resolveWorktree } from '@/src/repository';
import { DEFAULT_MODEL, readConfig } from '@/src/config';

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
const root = mkdtempSync(join(tmpdir(), 'iglo-benchmark-'));
try {
  mkdirSync(join(root, '.git/objects'), { recursive: true });
  mkdirSync(join(root, '.git/refs'));
  await Bun.write(join(root, '.git/HEAD'), 'ref: refs/heads/main\n');
  mkdirSync(join(root, '.agent/memory-index/vectors'), { recursive: true });
  const config = {
    project: 'benchmark',
    embedding: { model: dimensions === 4096 ? DEFAULT_MODEL : 'fixture-model' },
  };
  await Bun.write(join(root, '.agent/memory.json'), JSON.stringify(config));
  const profile = profileFor(config.embedding.model, dimensions);
  const vector = Array.from({ length: dimensions }, (_, i) => Math.fround(((i % 11) - 5) / 6));
  const bytes = vectorBytes(vector);
  const vectorHash = 'sha256:' + sha256(bytes);
  const snapshot: Snapshot = {
    schemaVersion: 3,
    project: config.project,
    preparedAt: new Date().toISOString(),
    profile,
    documents: 10000,
    chunks: [],
    sources: [],
    lexical: buildLexical([]),
    items: [],
    itemLexical: buildLexical([]),
  };
  for (let i = 0; i < 10000; i++) {
    const parsed = chunkSource(
      config.project,
      `.agent/knowledge/${i}.md`,
      '# Authentication\nRefresh token rotation keeps sessions safe.',
      config.embedding.model,
    );
    const chunk = parsed.chunks[0]!;
    snapshot.sources.push(parsed.document);
    const name = vectorName(profile, chunk.chunkHash);
    await Bun.write(join(root, '.agent/memory-index/vectors', name), bytes);
    snapshot.chunks.push({ ...chunk, vector: name, vectorHash });
  }
  snapshot.lexical = buildLexical(snapshot.chunks);
  await Bun.write(join(root, '.agent/memory-index/snapshot.json'), JSON.stringify(snapshot));
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    if (process.env.IGLO_BENCH_COLD === '1') {
      const cold = Bun.spawnSync([
        'python3',
        '-c',
        'import os,sys\nfor root,ds,fs in os.walk(sys.argv[1]):\n for f in fs:\n  fd=os.open(os.path.join(root,f),os.O_RDONLY);os.fsync(fd);os.posix_fadvise(fd,0,0,os.POSIX_FADV_DONTNEED);os.close(fd)',
        root,
      ]);
      if (cold.exitCode !== 0) throw new Error('Cache eviction failed');
    }
    const started = performance.now();
    let result: { results: unknown[] };
    if (process.env.IGLO_BENCH_CLI === '1') {
      const child = Bun.spawnSync([resolve('dist/benchmark-cli'), 'search', 'refresh token'], {
        cwd: root,
        env: {
          ...process.env,
          OPENROUTER_API_KEY: 'dummy-benchmark',
          // Stub responses must never reach the user's paid-call cache.
          IGLO_MEMORY_CACHE: 'off',
          IGLO_BENCH_DIMENSIONS: String(dimensions),
          PATH: '/nonexistent',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (child.exitCode !== 0) throw new Error('Benchmark CLI failed');
      result = JSON.parse(child.stdout.toString());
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
        },
      );
    }
    JSON.stringify(result);
    samples.push(performance.now() - started);
    if (result.results.length !== 8) throw new Error('Unexpected results');
  }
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
        chunks: 10000,
        mode: process.env.IGLO_BENCH_COLD === '1' ? 'fadvise-cold' : 'warm',
        samplesMs: samples,
        maxMs: Math.max(...samples),
        underOneSecond: samples.every((ms) => ms < 1000),
        scope:
          process.env.IGLO_BENCH_CLI === '1'
            ? 'compiled production CLI with controlled fetch responses for embedding, expansion and rerank; includes process startup, request/response serialization, discovery/config/load/validate/fusion/output; remote wait zero'
            : 'in-process search() with stubbed embedding, expansion and rerank; local discovery/config/lock/load/validate/fusion/excerpt/serialization; excludes process startup and HTTP transport',
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
