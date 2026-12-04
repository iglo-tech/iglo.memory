import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  renameSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { prepare, terminalProgress } from '@/src/prepare';
import { usage } from '@/src/arguments';
import { search, status, gc } from '@/src/search';
import {
  readSnapshot,
  indexPath,
  parseSnapshot,
  loadVectors,
  readVector,
  saveVector,
  vectorBytes,
  type Snapshot,
} from '@/src/store';
import { formattedInput, sha256 } from '@/src/chunks';
import { fixture, repository, cleanup, cli, schema3Index } from '@/test/helpers';
const packFile = (snapshot: Pick<Snapshot, 'vectorPack'>) =>
  `vectors-${snapshot.vectorPack!.checksum.slice('xxh3:'.length)}.pack`;
import type { Config } from '@/src/config';
const config: Config = {
  project: 'fixture',
  embedding: { model: 'openai/text-embedding-3-small' },
};
function setup() {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  return root;
}
const noCredential = () => {
  throw new Error('CREDENTIAL_READ');
};
afterEach(cleanup);

test('real offline empty prepare/search/status/gc CLI and no implicit refresh', async () => {
  const root = setup();
  const home = fixture();
  expect((await cli(root, home, ['search', 'hello'])).value.error.code).toBe('INDEX_NOT_READY');
  const prepared = await cli(root, home, ['prepare']);
  expect(prepared.exit).toBe(0);
  expect(prepared.value.chunks).toBe(0);
  const bytes = readFileSync(join(indexPath(root), 'snapshot.json'));
  writeFileSync(join(root, '.agent/knowledge/new.md'), 'not prepared');
  expect((await cli(root, home, ['search', 'hello'])).value.results).toEqual([]);
  expect((await cli(root, home, ['status'])).value.documents).toBe(0);
  expect((await cli(root, home, ['gc'])).value.removedVectors).toBe(0);
  expect(readFileSync(join(indexPath(root), 'snapshot.json'))).toEqual(bytes);
});

test('prepare/reuse/edit/failure/delete/GC with snapshot-only search and orphan reuse', async () => {
  const root = setup();
  const path = join(root, '.agent/knowledge/auth.md');
  writeFileSync(path, '# Tokens\nRotate the refresh token.\n\n# Cookies\nStore cookies securely.');
  const calls: string[][] = [];
  const embedding = async (inputs: string[]) => {
    calls.push(inputs);
    return inputs.map((input) => (input.includes('Cookies') ? [0, 1] : [1, 0]));
  };
  const first = await prepare(root, config, embedding, () => 'dummy');
  expect(first.embeddedVectors).toBe(2);
  expect(calls).toHaveLength(1);
  const old = readFileSync(join(indexPath(root), 'snapshot.json'));
  const second = await prepare(root, config, embedding, noCredential);
  expect(second.reusedVectors).toBe(2);
  expect(calls).toHaveLength(1);
  const before = readFileSync(path);
  writeFileSync(path, before.toString().replace('Rotate', 'Renew'));
  const changed = await prepare(root, config, embedding, () => 'dummy');
  expect(changed.embeddedVectors).toBe(1);
  expect(changed.reusedVectors).toBe(1);
  const current = readFileSync(join(indexPath(root), 'snapshot.json'));
  writeFileSync(path, '# Changed\nDifferent content');
  await expect(
    prepare(
      root,
      config,
      async () => {
        throw new Error('API_FAILURE');
      },
      () => 'dummy',
    ),
  ).rejects.toThrow();
  expect(readFileSync(join(indexPath(root), 'snapshot.json'))).toEqual(current);
  // Remove canonical source directory entirely: search still uses stored text/locations.
  renameSync(join(root, '.agent/knowledge'), join(root, '.agent/sources-unavailable'));
  const result = await search(
    root,
    config,
    'refresh token',
    async (inputs) => {
      expect(inputs).toEqual(['refresh token']);
      return [[1, 0]];
    },
    () => 'dummy',
    {
      expansion: async () => ({ lex: [], vec: [], hyde: [] }),
      reranking: async (_query, documents) => documents.map((_, index) => ({ index, score: 1 })),
      minimumScore: 0,
    },
  );
  expect(result.results[0]!.heading).toBe('Tokens');
  expect(result.results[0]!.snippet).toContain('Renew');
  const collected = await gc(root, config);
  expect(collected.removedVectors).toBe(1);
  expect(collected.retainedVectors).toBe(2);
  const preparedStatus = await status(root, config);
  expect(preparedStatus.documents).toBe(1);
  expect(preparedStatus.schemaVersion).toBe(4);
  expect(preparedStatus.lexicalProfile).toBe('identifier-bm25-v1');
  expect(old.equals(current)).toBe(false);
  // Published vectors live in the snapshot's pack: once the snapshot is lost,
  // nothing maps them, so prepare embeds again (the paid-call cache, on by
  // default, answers that) and removes the unreadable pack.
  renameSync(join(root, '.agent/sources-unavailable'), join(root, '.agent/knowledge'));
  writeFileSync(path, before.toString().replace('Rotate', 'Renew'));
  rmSync(join(indexPath(root), 'snapshot.json'));
  expect(await prepare(root, config, embedding, () => 'dummy')).toMatchObject({
    reusedVectors: 0,
    embeddedVectors: 2,
  });
  expect(readdirSync(indexPath(root)).filter((name) => name.endsWith('.pack'))).toHaveLength(1);
  // Vectors a snapshot drops are staged again, reusable until gc removes them.
  rmSync(path);
  expect((await prepare(root, config, embedding, noCredential)).chunks).toBe(0);
  expect((await gc(root, config)).removedVectors).toBe(2);
});

test('help prints JSON usage outside a worktree; -- passes a query that starts with -', async () => {
  const home = fixture();
  for (const form of ['--help', '-h', 'help']) {
    const result = await cli(fixture(), home, [form]);
    expect(result.exit).toBe(0);
    expect(result.value).toEqual(usage);
    expect(result.stderr).toBe('');
  }
  const root = setup();
  expect((await cli(root, home, ['prepare'])).exit).toBe(0);
  const dashed = await cli(root, home, ['search', '--', '-v flag meaning']);
  expect(dashed.exit).toBe(0);
  expect(dashed.value.query).toBe('-v flag meaning');
  expect(dashed.value.results).toEqual([]);
  const rejected = await cli(root, home, ['search', '-v flag meaning']);
  expect(rejected.exit).toBe(1);
  expect(rejected.value.error.code).toBe('ARGUMENT_INVALID');
});

test('prepare reports progress only to a terminal', async () => {
  const root = setup();
  const home = fixture();
  for (let i = 0; i < 3; i++) writeFileSync(join(root, `.agent/knowledge/${i}.md`), `note ${i}`);
  const messages: string[] = [];
  const embedding = async (inputs: string[]) => inputs.map(() => [1, 0]);
  await prepare(
    root,
    config,
    embedding,
    () => 'dummy',
    (message) => messages.push(message),
  );
  expect(messages[0]).toBe(
    'Scanned 3 documents (0 unchanged, not read again): 3 chunks and 0 list items, 0 reused from the index, 0 from the cache, 3 to embed (48 tokens, estimated $0.000001, cap $1).',
  );
  expect(messages.at(-1)).toBe('Embedded 3 of 3 passages.');
  const written: string[] = [];
  const stream = (isTTY: boolean) => ({ isTTY, write: (text: string) => written.push(text) });
  terminalProgress(stream(false))('hidden');
  terminalProgress({ write: (text: string) => written.push(text) })('hidden');
  expect(written).toEqual([]);
  terminalProgress(stream(true))('shown');
  expect(written).toEqual(['shown\n']);
  // A real non-terminal run (agents, cron) leaves stderr empty.
  const result = await cli(root, home, ['prepare']);
  expect(result.exit).toBe(0);
  expect(result.value.reusedVectors).toBe(3);
  expect(result.stderr).toBe('');
});

test('a missing root that held indexed notes fails prepare and keeps the snapshot', async () => {
  const root = setup();
  const home = fixture();
  writeFileSync(join(root, '.agent/decisions/a.md'), '# Decision\nKeep the snapshot.');
  const embedding = async (inputs: string[]) => inputs.map(() => [1, 0]);
  expect((await prepare(root, config, embedding, () => 'dummy')).documents).toBe(1);
  const snapshot = join(indexPath(root), 'snapshot.json');
  // A missing root with nothing indexed from it is treated as empty.
  rmSync(join(root, '.agent/knowledge'), { recursive: true });
  expect((await prepare(root, config, embedding, noCredential)).documents).toBe(1);
  const bytes = readFileSync(snapshot);
  const moved = join(root, '.agent/moved');
  renameSync(join(root, '.agent/decisions'), moved);
  const result = await cli(root, home, ['prepare']);
  expect(result.exit).toBe(1);
  expect(result.value.error.code).toBe('SOURCE_MISSING');
  expect(result.value.error.action).toContain('iglo.memory init');
  expect(result.stdout).not.toContain(root);
  await expect(prepare(root, config, embedding, noCredential)).rejects.toThrow('is missing');
  // A snapshot from another profile still protects its documents.
  const other: Config = { ...config, embedding: { model: 'fixture/other-model' } };
  await expect(prepare(root, other, embedding, noCredential)).rejects.toThrow('is missing');
  expect(readFileSync(snapshot)).toEqual(bytes);
  expect((await status(root, config)).documents).toBe(1);
  // Recreating the folder empty is the explicit way to drop its notes.
  mkdirSync(join(root, '.agent/decisions'));
  expect((await prepare(root, config, embedding, noCredential)).documents).toBe(0);
});

test('a fresh worktree without an empty source folder still prepares', async () => {
  const root = setup();
  const home = fixture();
  rmSync(join(root, '.agent/decisions'), { recursive: true });
  writeFileSync(join(root, '.agent/knowledge/a.md'), '# Note\nIndexed.');
  const embedding = async (inputs: string[]) => inputs.map(() => [1, 0]);
  expect((await prepare(root, config, embedding, () => 'dummy')).documents).toBe(1);
  const again = await cli(root, home, ['prepare']);
  expect(again.exit).toBe(0);
  expect(again.value.reusedVectors).toBe(1);
});

test('init adds .gitkeep to source folders without replacing existing files', async () => {
  const root = repository();
  const home = fixture();
  mkdirSync(join(root, '.agent/decisions'), { recursive: true });
  writeFileSync(join(root, '.agent/decisions/.gitkeep'), 'kept');
  const result = await cli(root, home, ['init'], 'dummy-key');
  expect(result.exit).toBe(0);
  expect(Object.keys(result.value).sort()).toEqual([
    'credentialSource',
    'credentialsMigrated',
    'credentialsSaved',
    'project',
  ]);
  expect(readFileSync(join(root, '.agent/knowledge/.gitkeep'), 'utf8')).toBe('');
  expect(readFileSync(join(root, '.agent/decisions/.gitkeep'), 'utf8')).toBe('kept');
  expect((await cli(root, home, ['init'], 'dummy-key')).exit).toBe(0);
});

test('missing pack status, corrupt pack failure, profile mismatch and safe GC authority', async () => {
  const root = setup();
  writeFileSync(join(root, '.agent/knowledge/a.md'), 'alpha');
  const embedding = async () => [[1, 0]];
  await prepare(root, config, embedding, () => 'dummy');
  const snapshot = readSnapshot(root, config);
  const pack = join(indexPath(root), packFile(snapshot));
  rmSync(pack);
  expect((await status(root, config)).missingVectors).toBe(1);
  await expect(search(root, config, 'a', embedding, noCredential)).rejects.toThrow(
    'index is invalid',
  );
  await expect(gc(root, config)).rejects.toThrow('index is invalid');
  await prepare(root, config, embedding, () => 'dummy');
  writeFileSync(pack, Buffer.alloc(8));
  await expect(status(root, config)).rejects.toThrow('index is invalid');
  // Same length, other bytes: the checksum catches it.
  writeFileSync(pack, vectorBytes([0, 1]));
  await expect(status(root, config)).rejects.toThrow('index is invalid');
  expect(() => readSnapshot(root, { ...config, embedding: { model: 'changed' } })).toThrow(
    'incompatible',
  );
  const files = readdirSync(indexPath(root));
  writeFileSync(join(indexPath(root), 'snapshot.json'), '{');
  await expect(gc(root, config)).rejects.toThrow('index is invalid');
  expect(readdirSync(indexPath(root))).toEqual(files);
  for (const field of [
    { source: '../../escape.md' },
    { startLine: 0 },
    { text: 'tampered' },
    { vector: '../escape.f32' },
  ]) {
    expect(() =>
      parseSnapshot({ ...snapshot, chunks: [{ ...snapshot.chunks[0], ...field }] }, config),
    ).toThrow();
  }
  for (const vectorPack of [
    undefined,
    { ...snapshot.vectorPack, count: 2 },
    { ...snapshot.vectorPack, checksum: 'xxh3:../../escape' },
  ])
    expect(() => parseSnapshot({ ...snapshot, vectorPack }, config)).toThrow('index is invalid');
});

test('65 unique inputs use 64+1 batches and a failed later batch leaves reusable orphans', async () => {
  const root = setup();
  for (let i = 0; i < 65; i++)
    writeFileSync(join(root, '.agent/knowledge', `${i}.md`), 'entry ' + i);
  const calls: number[] = [];
  await expect(
    prepare(
      root,
      config,
      async (inputs) => {
        calls.push(inputs.length);
        if (calls.length === 2) throw new Error('FAIL');
        return inputs.map(() => [1, 0]);
      },
      () => 'dummy',
    ),
  ).rejects.toThrow('FAIL');
  expect(calls).toEqual([64, 1]);
  expect(() => readSnapshot(root, config)).toThrow('No prepared index');
  const result = await prepare(
    root,
    config,
    async (inputs) => {
      expect(inputs.length).toBe(1);
      return [[1, 0]];
    },
    () => 'dummy',
  );
  expect(result.reusedVectors).toBe(64);
  expect(result.embeddedVectors).toBe(1);
});

test('simultaneous real command processes publish and read complete worktree-local snapshots', async () => {
  const first = setup();
  const second = setup();
  const home = fixture();
  await cli(first, home, ['prepare']);
  await cli(second, home, ['prepare']);
  const before = readFileSync(join(indexPath(second), 'snapshot.json'));
  for (let round = 0; round < 3; round++) {
    const results = await Promise.all([
      cli(first, home, ['prepare']),
      cli(first, home, ['search', 'query']),
      cli(first, home, ['status']),
      cli(first, home, ['gc']),
    ]);
    for (const result of results) expect(result.exit).toBe(0);
    expect(readSnapshot(first, config).chunks).toEqual([]);
  }
  expect(readFileSync(join(indexPath(second), 'snapshot.json'))).toEqual(before);
});

test('binary loader retains float32 values and rejects zero/nonfinite data even with matching digest', async () => {
  const root = setup();
  writeFileSync(join(root, '.agent/knowledge/a.md'), 'alpha');
  await prepare(
    root,
    config,
    async () => [[Math.fround(0.1), Math.fround(0.2)]],
    () => 'dummy',
  );
  const snapshot = readSnapshot(root, config);
  const chunk = snapshot.chunks[0]!;
  expect(Array.from(loadVectors(root, snapshot).vectors.get(chunk.vector)!)).toEqual([
    Math.fround(0.1),
    Math.fround(0.2),
  ]);
  // A staged vector file (as an interrupted preparation leaves it).
  const receipt = saveVector(root, snapshot.profile, chunk.chunkHash, [0.1, 0.2]);
  expect(Array.from(readVector(root, receipt))).toEqual([Math.fround(0.1), Math.fround(0.2)]);
  const path = join(indexPath(root), 'vectors', receipt.vector);
  // A float32 subnormal squares to a nonzero double, so this vector is not all zero.
  const subnormal = vectorBytes([1e-45, -0]);
  writeFileSync(path, subnormal);
  expect(
    Array.from(readVector(root, { ...receipt, vectorHash: 'sha256:' + sha256(subnormal) })),
  ).toEqual([Math.fround(1e-45), -0]);
  const snapshotPath = join(indexPath(root), 'snapshot.json');
  const stored = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  for (const values of [
    [0, 0],
    [-0, 0],
    [NaN, 1],
    [Infinity, 1],
    [1, -Infinity],
  ]) {
    const bytes = vectorBytes(values);
    writeFileSync(path, bytes);
    expect(() => readVector(root, { ...receipt, vectorHash: 'sha256:' + sha256(bytes) })).toThrow(
      'index is invalid',
    );
    // The same values in a pack whose checksum matches them.
    const checksum = 'xxh3:' + Bun.hash.xxHash3(bytes).toString(16).padStart(16, '0');
    const vectorPack = { checksum, count: 1 };
    writeFileSync(snapshotPath, JSON.stringify({ ...stored, vectorPack }));
    writeFileSync(join(indexPath(root), packFile({ vectorPack })), bytes);
    const tampered = readSnapshot(root, config);
    expect(() => loadVectors(root, tampered)).toThrow('index is invalid');
  }
});

test('committed populated snapshots work in fresh linked worktrees with concurrent source-unreadable searches', async () => {
  const { chmodSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const root = setup();
  const linked = fixture();
  function git(args: string[]) {
    const result = Bun.spawnSync(['git', '-C', root, ...args], { stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) throw new Error('Git fixture failed');
  }
  git(['init', '--quiet']);
  const text = 'A prepared passage. ' + 'Long source content remains in the snapshot. '.repeat(30);
  writeFileSync(join(root, '.agent/knowledge/passage.md'), text);
  await prepare(
    root,
    config,
    async () => [[1, 0]],
    () => 'fixture',
  );
  git(['add', '.agent']);
  git([
    '-c',
    'user.name=QA',
    '-c',
    'user.email=qa@example.invalid',
    'commit',
    '-qm',
    'prepared fixture',
  ]);
  git(['worktree', 'add', '--quiet', '-b', 'linked-fixture', linked]);
  const originals = [root, linked].map((path) =>
    readFileSync(join(indexPath(path), 'snapshot.json')),
  );
  const home = fixture();
  const trusted = join(home, 'trusted.toml');
  writeFileSync(trusted, '');
  const children = [root, linked].map((path) => {
    chmodSync(join(path, '.agent/knowledge'), 0);
    const script = `import {search} from '@/src/search';console.log(JSON.stringify(await search(${JSON.stringify(path)},${JSON.stringify(config)},'prepared passage',async()=>[[1,0]],()=> 'fixture',{expansion:async()=>({lex:[],vec:[],hyde:[]}),reranking:async(q,docs)=>docs.map((d,index)=>({index,score:1})),minimumScore:0}))); `;
    return Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        `--config=${trusted}`,
        `--tsconfig-override=${resolve('tsconfig.json')}`,
        '-e',
        script,
      ],
      {
        cwd: path,
        env: { ...process.env, HOME: home, OPENROUTER_API_KEY: undefined, PATH: '/nonexistent' },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
  });
  try {
    for (const child of children) {
      const result = JSON.parse(await new Response(child.stdout).text());
      expect(await child.exited).toBe(0);
      expect(result.results[0].source).toBe('.agent/knowledge/passage.md');
      expect(Array.from(result.results[0].snippet).length).toBe(401);
      expect(result.results[0].snippet).not.toBe(text);
    }
    for (const [i, path] of [root, linked].entries())
      expect(readFileSync(join(indexPath(path), 'snapshot.json'))).toEqual(originals[i]!);
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
    for (const path of [root, linked]) chmodSync(join(path, '.agent/knowledge'), 0o755);
  }
});

test('the pack holds every vector once, with the values and norms embedded', async () => {
  const root = setup();
  // Two equal list items share one input and one vector, which the pack holds once.
  for (let i = 0; i < 1030; i++) writeFileSync(join(root, `.agent/knowledge/${i}.md`), `note ${i}`);
  writeFileSync(join(root, '.agent/knowledge/list.md'), '- same\n- same\n');
  const embedded = new Map<string, number[]>();
  let next = 0;
  await prepare(
    root,
    config,
    async (inputs) =>
      inputs.map((input) => {
        const values = [Math.fround(++next / 7), Math.fround(1 / next)];
        embedded.set(input, values);
        return values;
      }),
    () => 'dummy',
  );
  const snapshot = readSnapshot(root, config);
  expect([snapshot.chunks.length, snapshot.items.length]).toEqual([1031, 2]);
  expect(snapshot.items[0]!.vector).toBe(snapshot.items[1]!.vector);
  expect(snapshot.vectorPack!.count).toBe(1032);
  expect(statSync(join(indexPath(root), packFile(snapshot))).size).toBe(1032 * 2 * 4);
  // Published vectors are not also kept as staged files.
  expect(readdirSync(join(indexPath(root), 'vectors'))).toEqual([]);
  const loaded = loadVectors(root, snapshot);
  expect(loaded.missingVectors).toBe(0);
  expect(loaded.vectors.size).toBe(1032);
  for (const chunk of [...snapshot.chunks, ...snapshot.items]) {
    const values = embedded.get(formattedInput(config.project, chunk, config.embedding.model))!;
    expect(Array.from(loaded.vectors.get(chunk.vector)!)).toEqual(values);
    expect(loaded.norms.get(chunk.vector)).toBe(
      Math.sqrt(values[0]! * values[0]! + values[1]! * values[1]!),
    );
  }
  rmSync(join(indexPath(root), packFile(snapshot)));
  const partial = loadVectors(root, snapshot, true);
  expect(partial.missingVectors).toBe(1032);
  expect(partial.vectors.size).toBe(0);
  expect(() => loadVectors(root, snapshot)).toThrow('index is invalid');
});

test('a schema-3 index (one file per vector) is rebuilt into a pack, reusing every vector', async () => {
  const root = setup();
  writeFileSync(join(root, '.agent/knowledge/a.md'), '# Deploy\n- Merge first\n- Then tag\n');
  writeFileSync(join(root, '.agent/knowledge/b.md'), 'Prose about rollbacks.');
  let next = 0;
  const embedding = async (inputs: string[]) =>
    inputs.map(() => [Math.fround(++next / 3), Math.fround(1 / next)]);
  await prepare(root, config, embedding, () => 'dummy');
  const before = readSnapshot(root, config);
  const query = async () => [[1, 0.5]];
  const options = {
    expansion: null,
    reranking: async (_query: string, documents: string[]) =>
      documents.map((_, index) => ({ index, score: 1 - index / 100 })),
    minimumScore: 0,
    abstention: null,
    judging: null,
  };
  const expected = await search(root, config, 'merge rollback', query, () => 'dummy', options);
  schema3Index(root, config);
  expect(readdirSync(join(indexPath(root), 'vectors'))).toHaveLength(2 * 4);
  await expect(search(root, config, 'merge', query, () => 'dummy', options)).rejects.toMatchObject({
    code: 'INDEX_INCOMPATIBLE',
  });
  await expect(status(root, config)).rejects.toMatchObject({ code: 'INDEX_INCOMPATIBLE' });
  const rebuilt = await prepare(root, config, embedding, noCredential);
  expect(rebuilt).toMatchObject({ chunks: 2, items: 2, reusedVectors: 4, embeddedVectors: 0 });
  expect(readdirSync(join(indexPath(root), 'vectors'))).toEqual([]);
  const after = readSnapshot(root, config);
  expect(after.vectorPack).toEqual(before.vectorPack);
  const { vectorPack: _a, preparedAt: _b, ...rest } = after;
  const { vectorPack: _c, preparedAt: _d, ...restBefore } = before;
  expect(rest).toEqual(restBefore);
  const again = await search(root, config, 'merge rollback', query, () => 'dummy', options);
  expect({ ...again, preparedAt: '' }).toEqual({ ...expected, preparedAt: '' });
});
