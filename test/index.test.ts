import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  renameSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { prepare, terminalProgress } from '@/src/prepare';
import { usage } from '@/src/arguments';
import { search, status, gc } from '@/src/search';
import { buildIndex } from '@/src/build-index';
import { indexPath } from '@/src/legacy-index';
import { vectorBytes } from '@/src/store';
import { activeProfile, profileShort, readStore, vectorKey } from '@/src/vectors';
import { formattedInput, sha256 } from '@/src/chunks';
import { fixture, repository, cleanup, cli, legacyIndex } from '@/test/helpers';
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
/** Every file under .agent/memory-vectors, relative to it, sorted; none when it is missing. */
function storeFiles(root: string, suffix = '') {
  const store = join(root, '.agent/memory-vectors');
  if (!existsSync(store)) return [];
  return (readdirSync(store, { recursive: true }) as string[])
    .filter((path) => path.endsWith(suffix) && /(\.f32|\.skip|roots\/\w+)$/.test(path))
    .sort();
}
/** The active profile's folder of `model`. */
const profileFolder = (root: string, model = config.embedding.model) =>
  join(root, '.agent/memory-vectors/v1', profileShort(activeProfile(model)));
const options = {
  expansion: null,
  reranking: async (_query: string, documents: string[]) =>
    documents.map((_, index) => ({ index, score: 1 - index / 100 })),
  minimumScore: 0,
  abstention: null,
  judging: null,
};
afterEach(cleanup);

test('real offline empty prepare/search/status/gc CLI; only prepare writes the store', async () => {
  const root = setup();
  const home = fixture();
  // No notes: nothing to search, no key needed, nothing written.
  const empty = await cli(root, home, ['search', 'hello']);
  expect(empty.exit).toBe(0);
  expect(empty.value).toMatchObject({ responseVersion: 3, found: false, reason: 'empty_index' });
  expect(existsSync(join(root, '.agent/memory-vectors'))).toBe(false);
  const prepared = await cli(root, home, ['prepare']);
  expect(prepared.exit).toBe(0);
  expect(prepared.value).toMatchObject({ responseVersion: 3, chunks: 0, written: 0, removed: 0 });
  expect(prepared.value).not.toHaveProperty('preparedAt');
  expect(existsSync(profileFolder(root))).toBe(true);
  expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe(
    '.agent/memory-vectors/** binary -diff\n',
  );
  const files = storeFiles(root);
  writeFileSync(join(root, '.agent/knowledge/new.md'), 'not prepared');
  // An unprepared note is searched without prepare; it needs the key to embed.
  expect((await cli(root, home, ['search', 'hello'])).value.error.code).toBe('API_KEY_MISSING');
  const described = await cli(root, home, ['status']);
  expect(described.value).toMatchObject({
    responseVersion: 3,
    layout: 'v1',
    documents: 1,
    stale: true,
    index: { vectors: 0, unembedded: 1 },
  });
  expect(described.value).not.toHaveProperty('schemaVersion');
  expect(described.value).not.toHaveProperty('freshness');
  expect((await cli(root, home, ['gc'])).value).toMatchObject({
    responseVersion: 3,
    removed: 0,
    retainedVectors: 0,
    removedProfiles: 0,
  });
  expect(storeFiles(root)).toEqual(files);
});

test('prepare/reuse/edit/failure/delete/gc, and search from committed vectors only', async () => {
  const root = setup();
  const path = join(root, '.agent/knowledge/auth.md');
  writeFileSync(path, '# Tokens\nRotate the refresh token.\n\n# Cookies\nStore cookies securely.');
  const calls: string[][] = [];
  const embedding = async (inputs: string[]) => {
    calls.push(inputs);
    return inputs.map((input) => (input.includes('Cookies') ? [0, 1] : [1, 0]));
  };
  const first = await prepare(root, config, embedding, () => 'dummy');
  expect(first).toMatchObject({ embeddedVectors: 2, written: 2, removed: 0 });
  expect(calls).toHaveLength(1);
  expect(storeFiles(root, '.f32')).toHaveLength(2);
  const second = await prepare(root, config, embedding, noCredential);
  expect(second).toMatchObject({ reusedVectors: 2, written: 0, removed: 0 });
  expect(calls).toHaveLength(1);
  const before = readFileSync(path).toString();
  writeFileSync(path, before.replace('Rotate', 'Renew'));
  const changed = await prepare(root, config, embedding, () => 'dummy');
  // The edited passage's new vector is written; its old one is collected.
  expect(changed).toMatchObject({ embeddedVectors: 1, reusedVectors: 1, written: 1, removed: 1 });
  const current = storeFiles(root);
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
  // A failed prepare deletes nothing.
  expect(storeFiles(root)).toEqual(current);
  writeFileSync(path, before.replace('Rotate', 'Renew'));
  // Every passage has a vector: search embeds only the question.
  const result = await search(
    root,
    config,
    'refresh token',
    async (inputs) => {
      expect(inputs).toEqual(['refresh token']);
      return [[1, 0]];
    },
    () => 'dummy',
    { ...options, expansion: async () => ({ lex: [], vec: [], hyde: [] }) },
  );
  expect(result).toMatchObject({
    responseVersion: 3,
    stale: false,
    index: { vectors: 2, unembedded: 0, autoEmbedded: 0, skipped: 0, invalid: [] },
  });
  expect(result).not.toHaveProperty('preparedAt');
  expect(result.results[0]!.heading).toBe('Tokens');
  expect(result.results[0]!.snippet).toContain('Renew');
  expect(await gc(root, config)).toMatchObject({ removed: 0, retainedVectors: 2 });
  const preparedStatus = await status(root, config);
  expect(preparedStatus).toMatchObject({ documents: 1, layout: 'v1', stale: false });
  expect(preparedStatus.lexicalProfile).toBe('identifier-bm25-v1');
  // A lost store is embedded again.
  rmSync(join(root, '.agent/memory-vectors'), { recursive: true });
  expect(await prepare(root, config, embedding, () => 'dummy')).toMatchObject({
    reusedVectors: 0,
    embeddedVectors: 2,
  });
  // A deleted note's vectors go with the next prepare.
  rmSync(path);
  expect(await prepare(root, config, embedding, noCredential)).toMatchObject({
    chunks: 0,
    removed: 2,
  });
  expect(storeFiles(root, '.f32')).toEqual([]);
  expect((await gc(root, config)).removed).toBe(0);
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
    'Scanned 3 documents: 3 chunks and 0 list items, 0 vectors reused from .agent/memory-vectors, 0 moved from .agent/memory-index, 0 from the cache, 3 to embed (48 tokens, estimated $0.000001, cap $1).',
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

test('a missing root that held notes fails prepare and gc, per profile, and deletes nothing', async () => {
  const root = setup();
  const home = fixture();
  writeFileSync(join(root, '.agent/decisions/a.md'), '# Decision\nKeep the vectors.');
  const embedding = async (inputs: string[]) => inputs.map(() => [1, 0]);
  expect((await prepare(root, config, embedding, () => 'dummy')).documents).toBe(1);
  // A root marker records which roots held notes; an empty root has none.
  expect(storeFiles(root, 'roots/decisions')).toHaveLength(1);
  expect(storeFiles(root, 'roots/knowledge')).toEqual([]);
  // A missing root with nothing recorded from it is treated as empty.
  rmSync(join(root, '.agent/knowledge'), { recursive: true });
  expect((await prepare(root, config, embedding, noCredential)).documents).toBe(1);
  const files = storeFiles(root);
  const moved = join(root, '.agent/moved');
  renameSync(join(root, '.agent/decisions'), moved);
  const result = await cli(root, home, ['prepare']);
  expect(result.exit).toBe(1);
  expect(result.value.error.code).toBe('SOURCE_MISSING');
  expect(result.value.error.action).toContain('iglo.memory init');
  expect(result.stdout).not.toContain(root);
  await expect(prepare(root, config, embedding, noCredential)).rejects.toThrow('is missing');
  await expect(gc(root, config)).rejects.toMatchObject({ code: 'SOURCE_MISSING' });
  expect((await cli(root, home, ['gc', '--all-profiles'])).value.error.code).toBe('SOURCE_MISSING');
  expect(storeFiles(root)).toEqual(files);
  // Markers are per profile: another model has none, so its prepare goes on, and
  // leaves this profile's vectors alone.
  const other: Config = { ...config, embedding: { model: 'fixture/other-model' } };
  expect((await prepare(root, other, embedding, noCredential)).documents).toBe(0);
  for (const file of files) expect(storeFiles(root)).toContain(file);
  // Status reads the notes as they are: none.
  expect(await status(root, config)).toMatchObject({ documents: 0, stale: false });
  // Recreating the folder empty is the explicit way to drop its notes.
  mkdirSync(join(root, '.agent/decisions'));
  expect(await prepare(root, config, embedding, noCredential)).toMatchObject({
    documents: 0,
    removed: 1,
  });
  expect(storeFiles(root, 'roots/decisions')).toEqual([]);
});

test('init adds .gitkeep, the store folder and .gitattributes without replacing files', async () => {
  const root = repository();
  const home = fixture();
  mkdirSync(join(root, '.agent/decisions'), { recursive: true });
  writeFileSync(join(root, '.agent/decisions/.gitkeep'), 'kept');
  writeFileSync(join(root, '.gitattributes'), '*.png binary');
  const result = await cli(root, home, ['init'], 'dummy-key');
  expect(result.exit).toBe(0);
  expect(Object.keys(result.value).sort()).toEqual([
    'credentialSource',
    'credentialsMigrated',
    'credentialsSaved',
    'project',
    'responseVersion',
  ]);
  expect(result.stderr).toContain('Commit .agent/memory-vectors');
  expect(readFileSync(join(root, '.agent/knowledge/.gitkeep'), 'utf8')).toBe('');
  expect(readFileSync(join(root, '.agent/decisions/.gitkeep'), 'utf8')).toBe('kept');
  expect(existsSync(join(root, '.agent/memory-vectors/v1'))).toBe(true);
  expect(existsSync(join(root, '.agent/memory-index'))).toBe(false);
  expect((await cli(root, home, ['init'], 'dummy-key')).exit).toBe(0);
  // The line is added once, after the existing last line.
  expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe(
    '*.png binary\n.agent/memory-vectors/** binary -diff\n',
  );
});

test('init --no-credentials never asks for a key, and writes all of its files or none', async () => {
  const root = repository();
  const home = fixture();
  const result = await cli(root, home, ['init', '--no-credentials']);
  expect(result.exit).toBe(0);
  expect(result.value).toMatchObject({
    responseVersion: 3,
    credentialSource: 'missing',
    credentialsSaved: false,
    credentialsMigrated: false,
  });
  expect(existsSync(join(root, '.agent/memory.json'))).toBe(true);
  expect(existsSync(join(root, '.agent/memory-vectors/v1'))).toBe(true);
  expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe(
    '.agent/memory-vectors/** binary -diff\n',
  );
  // Without a key, plain init fails after its files; --no-credentials succeeds.
  const plain = repository();
  expect((await cli(plain, home, ['init'])).value.error.code).toBe('API_KEY_MISSING');
  // A .gitattributes that cannot be written (a symlink) leaves nothing behind.
  const blocked = repository();
  symlinkSync(join(fixture(), 'elsewhere'), join(blocked, '.gitattributes'));
  const failed = await cli(blocked, home, ['init', '--no-credentials']);
  expect(failed.exit).toBe(1);
  expect(failed.value.error.code).toBe('CONFIG_INVALID');
  expect(existsSync(join(blocked, '.agent'))).toBe(false);
  // Existing files stay; only what init created is undone.
  const existing = repository();
  mkdirSync(join(existing, '.agent/knowledge'), { recursive: true });
  writeFileSync(join(existing, '.agent/knowledge/a.md'), '# A');
  symlinkSync(join(fixture(), 'elsewhere'), join(existing, '.gitattributes'));
  expect((await cli(existing, home, ['init', '--no-credentials'])).exit).toBe(1);
  expect(readdirSync(join(existing, '.agent')).sort()).toEqual(['knowledge']);
  expect(readdirSync(join(existing, '.agent/knowledge'))).toEqual(['a.md']);
});

test('gc deletes unused, invalid and duplicate files of the active profile only', async () => {
  const root = setup();
  writeFileSync(join(root, '.agent/knowledge/a.md'), 'alpha');
  const embedding = async () => [[1, 0]];
  await prepare(root, config, embedding, () => 'dummy');
  const folder = profileFolder(root);
  const [kept] = storeFiles(root, '.f32');
  const key = kept!.split('/').at(-1)!.slice(0, 64);
  const bucket = join(folder, key.slice(0, 2));
  const file = (values: number[], name = key) => {
    const bytes = vectorBytes(values);
    const path = join(bucket, `${name}.${sha256(bytes).slice(0, 8)}.f32`);
    writeFileSync(path, bytes);
    return path;
  };
  // A valid duplicate whose name sorts after the winner, an unused key, a file
  // with the wrong digest, an unknown file and another profile's folder.
  const winner = join(root, '.agent/memory-vectors', kept!);
  let duplicate = winner;
  for (let k = 1; duplicate <= winner; k++) {
    if (duplicate !== winner) rmSync(duplicate);
    duplicate = file([0, k]);
  }
  const unused = file([1, 1], 'f'.repeat(64));
  const corrupt = join(bucket, `${key}.00000000.f32`);
  writeFileSync(corrupt, vectorBytes([1, 2]));
  const unknown = join(bucket, 'notes.txt');
  writeFileSync(unknown, 'mine');
  const otherModel: Config = { ...config, embedding: { model: 'fixture/other-model' } };
  await prepare(root, otherModel, embedding, () => 'dummy');
  const other = profileFolder(root, otherModel.embedding.model);
  // The winner is the first valid name: search uses it, and reports the corrupt one.
  const built = buildIndex(root, config);
  expect(Array.from(built.vectors.get(key)!)).toEqual([1, 0]);
  expect(built.stats.invalid).toEqual([
    join('.agent/memory-vectors', corrupt.slice(join(root, '.agent/memory-vectors').length + 1)),
  ]);
  expect(await gc(root, config)).toMatchObject({
    removed: 3,
    retainedVectors: 1,
    removedProfiles: 0,
  });
  for (const path of [duplicate, unused, corrupt]) expect(existsSync(path)).toBe(false);
  expect(existsSync(winner)).toBe(true);
  expect(existsSync(unknown)).toBe(true);
  expect(existsSync(other)).toBe(true);
  // A changed model reads its own profile, not this one: its notes are unembedded.
  expect(buildIndex(root, { ...config, embedding: { model: 'changed' } }).stats).toMatchObject({
    vectors: 0,
    unembedded: 1,
  });
  // Other profiles go only on request.
  const home = fixture();
  const all = await cli(root, home, ['gc', '--all-profiles']);
  expect(all.value).toMatchObject({ removed: 0, retainedVectors: 1, removedProfiles: 1 });
  expect(existsSync(other)).toBe(false);
  expect(existsSync(winner)).toBe(true);
  // A bucket that is a symlink is refused, and gc deletes nothing.
  const outside = fixture();
  writeFileSync(join(outside, `${'f'.repeat(64)}.00000000.f32`), 'x');
  symlinkSync(outside, join(folder, 'ff'));
  await expect(gc(root, config)).rejects.toMatchObject({
    code: 'INDEX_INVALID',
    details: { reason: 'not_directory' },
  });
  expect(readdirSync(outside)).toHaveLength(1);
  expect(existsSync(winner)).toBe(true);
});

test('65 unique inputs use 64+1 batches and a failed later batch keeps what was paid for', async () => {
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
  // The first batch's vectors were written at once.
  expect(storeFiles(root, '.f32')).toHaveLength(64);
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

test('simultaneous real command processes work on worktree-local stores', async () => {
  const first = setup();
  const second = setup();
  const home = fixture();
  await cli(first, home, ['prepare']);
  await cli(second, home, ['prepare']);
  const before = storeFiles(second);
  for (let round = 0; round < 3; round++) {
    const results = await Promise.all([
      cli(first, home, ['prepare']),
      cli(first, home, ['search', 'query']),
      cli(first, home, ['status']),
      cli(first, home, ['gc']),
    ]);
    for (const result of results) expect(result.exit).toBe(0);
    expect(buildIndex(first, config).index.chunks).toEqual([]);
  }
  expect(storeFiles(second)).toEqual(before);
});

test('the loader keeps float32 values and rejects zero or nonfinite data even with a matching digest', async () => {
  const root = setup();
  writeFileSync(join(root, '.agent/knowledge/a.md'), 'alpha');
  await prepare(
    root,
    config,
    async () => [[Math.fround(0.1), Math.fround(0.2)]],
    () => 'dummy',
  );
  const built = buildIndex(root, config);
  const key = built.index.chunks[0]!.vector;
  expect(Array.from(built.vectors.get(key)!)).toEqual([Math.fround(0.1), Math.fround(0.2)]);
  const profile = activeProfile(config.embedding.model);
  const bucket = join(profileFolder(root), key.slice(0, 2));
  rmSync(bucket, { recursive: true });
  mkdirSync(bucket);
  const write = (values: number[]) => {
    const bytes = vectorBytes(values);
    const name = `${key}.${sha256(bytes).slice(0, 8)}.f32`;
    writeFileSync(join(bucket, name), bytes);
    return name;
  };
  // A float32 subnormal squares to a nonzero double, so this vector is not all zero.
  const subnormal = write([1e-45, -0]);
  expect(Array.from(readStore(root, profile, [key]).vectors.get(key)!.values)).toEqual([
    Math.fround(1e-45),
    -0,
  ]);
  rmSync(join(bucket, subnormal));
  for (const values of [[0, 0], [-0, 0], [NaN, 1], [Infinity, 1], [1, -Infinity], []]) {
    const name = write(values);
    const store = readStore(root, profile, [key]);
    expect(store.vectors.size).toBe(0);
    expect(store.invalid).toEqual([
      `.agent/memory-vectors/v1/${profileShort(profile)}/${key.slice(0, 2)}/${name}`,
    ]);
    rmSync(join(bucket, name));
  }
});

test('committed vectors work in a fresh linked worktree with no prepare and no write', async () => {
  const { resolve } = await import('node:path');
  const root = setup();
  const linked = fixture();
  function git(args: string[], cwd = root) {
    const result = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) throw new Error('Git fixture failed');
    return result.stdout.toString();
  }
  git(['init', '--quiet']);
  const text =
    'A prepared passage. ' + 'Long source content is searched from the note. '.repeat(30);
  writeFileSync(join(root, '.agent/knowledge/passage.md'), text);
  await prepare(
    root,
    config,
    async () => [[1, 0]],
    () => 'fixture',
  );
  git(['add', '.agent', '.gitattributes']);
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
  // Git treats the vector files as binary.
  expect(
    git(
      [
        'check-attr',
        'diff',
        '--',
        storeFiles(linked, '.f32').map((p) => '.agent/memory-vectors/' + p)[0]!,
      ],
      linked,
    ),
  ).toContain('diff: unset');
  const home = fixture();
  const trusted = join(home, 'trusted.toml');
  writeFileSync(trusted, '');
  const children = [root, linked].map((path) => {
    const script = `import {search} from '@/src/search';let sent=[];const r=await search(${JSON.stringify(path)},${JSON.stringify(config)},'prepared passage',async(inputs)=>{sent.push(...inputs);return inputs.map(()=>[1,0])},()=> 'fixture',{expansion:null,reranking:async(q,docs)=>docs.map((d,index)=>({index,score:1})),minimumScore:0});console.log(JSON.stringify({...r,sent})); `;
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
        env: {
          ...process.env,
          HOME: home,
          OPENROUTER_API_KEY: undefined,
          XDG_CACHE_HOME: undefined,
          IGLO_MEMORY_CACHE_DIR: undefined,
          PATH: '/nonexistent',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
  });
  try {
    for (const child of children) {
      const result = JSON.parse(await new Response(child.stdout).text());
      expect(await child.exited).toBe(0);
      // Only the question is embedded: every passage's vector is committed.
      expect(result.sent).toEqual(['prepared passage']);
      expect(result).toMatchObject({ stale: false, index: { vectors: 1, unembedded: 0 } });
      expect(result.results[0].source).toBe('.agent/knowledge/passage.md');
      expect(Array.from(result.results[0].snippet).length).toBe(401);
    }
    // Searching wrote nothing into either worktree.
    for (const path of [root, linked]) expect(git(['status', '--porcelain'], path)).toBe('');
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  }
});

test('the store holds every vector once, with the values and norms embedded', async () => {
  const root = setup();
  // Two equal list items share one input and one vector, which is stored once.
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
  const built = buildIndex(root, config);
  const { index } = built;
  expect([index.chunks.length, index.items.length]).toEqual([1031, 2]);
  expect(index.items[0]!.vector).toBe(index.items[1]!.vector);
  expect(storeFiles(root, '.f32')).toHaveLength(1032);
  expect(built.stats).toMatchObject({ vectors: 1032, unembedded: 0 });
  const profile = activeProfile(config.embedding.model);
  for (const chunk of [...index.chunks, ...index.items]) {
    expect(chunk.vector).toBe(vectorKey(profile, chunk.chunkHash));
    const values = embedded.get(formattedInput(config.project, chunk, config.embedding.model))!;
    expect(Array.from(built.vectors.get(chunk.vector)!)).toEqual(values);
    expect(built.norms.get(chunk.vector)).toBe(
      Math.sqrt(values[0]! * values[0]! + values[1]! * values[1]!),
    );
  }
  rmSync(join(root, '.agent/memory-vectors', storeFiles(root, '.f32')[0]!));
  expect(buildIndex(root, config).stats).toMatchObject({ vectors: 1031, unembedded: 1 });
});

test('a v0.1.19 index is migrated without a provider call; search alone never deletes it', async () => {
  const root = setup();
  writeFileSync(join(root, '.agent/knowledge/a.md'), '# Deploy\n- Merge first\n- Then tag\n');
  writeFileSync(join(root, '.agent/knowledge/b.md'), 'Prose about rollbacks.');
  const vectorFor = (input: string) => {
    const digest = sha256(input);
    return [
      parseInt(digest.slice(0, 4), 16) / 65536 + 0.01,
      parseInt(digest.slice(4, 8), 16) / 65536 + 0.01,
    ];
  };
  const embedding = async (inputs: string[]) => inputs.map(vectorFor);
  await prepare(root, config, embedding, () => 'dummy');
  const query = async () => [[1, 0.5]];
  const expected = await search(root, config, 'merge rollback', query, () => 'dummy', options);
  // Only the index v0.1.19 wrote, in .agent/memory-index (2 profile dimensions).
  rmSync(join(root, '.agent/memory-vectors'), { recursive: true });
  legacyIndex(root, config, vectorFor);
  const legacy = readdirSync(indexPath(root)).sort();
  // search uses none of it and writes nothing: it is stale until prepare.
  const unprepared = await search(root, config, 'merge rollback', query, () => 'dummy', {
    ...options,
    autoEmbedCapUsd: 0,
  });
  expect(unprepared).toMatchObject({ stale: true, index: { vectors: 0, unembedded: 4 } });
  expect(readdirSync(indexPath(root)).sort()).toEqual(legacy);
  expect(existsSync(join(root, '.agent/memory-vectors'))).toBe(false);
  // prepare moves every vector (passages and items) and then deletes the old index.
  const migrated = await prepare(root, config, embedding, noCredential);
  expect(migrated).toMatchObject({
    chunks: 2,
    items: 2,
    migratedFromV4: 4,
    written: 4,
    reusedVectors: 0,
    embeddedVectors: 0,
    cachedVectors: 0,
  });
  expect(existsSync(indexPath(root))).toBe(false);
  const again = await search(root, config, 'merge rollback', query, () => 'dummy', options);
  expect({ ...again, index: { ...again.index, buildMs: 0 } }).toEqual({
    ...expected,
    index: { ...expected.index, buildMs: 0 },
  });
  // A damaged v0.1.19 index is not migrated; prepare embeds instead and still removes it.
  rmSync(join(root, '.agent/memory-vectors'), { recursive: true });
  legacyIndex(root, config, vectorFor);
  writeFileSync(join(indexPath(root), 'snapshot.json'), '{');
  let paid = 0;
  const repaired = await prepare(
    root,
    config,
    async (inputs) => {
      paid += inputs.length;
      return embedding(inputs);
    },
    () => 'dummy',
  );
  expect(repaired).toMatchObject({ migratedFromV4: 0, embeddedVectors: 4 });
  expect(paid).toBe(4);
  expect(existsSync(indexPath(root))).toBe(false);
});
