import { afterEach, expect, test } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { resolveRoot, resolveWorktree } from '@/src/repository';
import {
  DEFAULT_RERANK_MODEL,
  JUDGE_MODEL,
  judgeModel,
  readConfig,
  rerankModel,
  sourcesOf,
  validateConfig,
} from '@/src/config';

const fixtures: string[] = [];
function fixture() {
  // Physical path: macOS /tmp is a symlink and worktree discovery reports physical roots.
  const path = mkdtempSync(join(realpathSync('/tmp'), 'iglo-t01-'));
  fixtures.push(path);
  return path;
}
function admin(path: string) {
  mkdirSync(join(path, 'objects'), { recursive: true });
  mkdirSync(join(path, 'refs'));
  writeFileSync(join(path, 'HEAD'), 'ref: refs/heads/main\n');
}
function repo() {
  const root = fixture();
  admin(join(root, '.git'));
  return root;
}
afterEach(() => {
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});

test('physical nested cwd resolves the nearest normal worktree', () => {
  const root = repo();
  const nested = join(root, 'a', 'b');
  mkdirSync(nested, { recursive: true });
  expect(resolveWorktree(nested)).toBe(root);
  admin(join(root, 'a', '.git'));
  expect(resolveWorktree(nested)).toBe(join(root, 'a'));
  const alias = join(fixture(), 'alias');
  symlinkSync(nested, alias);
  expect(resolveWorktree(alias)).toBe(join(root, 'a'));
});

test('relative linked gitfile uses worktree root, not common administration', () => {
  const root = repo();
  const linked = join(root, 'linked');
  mkdirSync(linked);
  const metadata = join(root, '.git', 'worktrees', 'linked');
  mkdirSync(metadata, { recursive: true });
  writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/topic\n');
  writeFileSync(join(metadata, 'commondir'), '../..\n');
  writeFileSync(join(linked, '.git'), 'gitdir: ../.git/worktrees/linked\n');
  expect(resolveWorktree(linked)).toBe(linked);
});

test('malformed nearest markers never fall through to enclosing repository', () => {
  for (const text of ['', 'gitdir: \n', 'gitdir: /missing\n', 'gitdir: foo\nextra']) {
    const root = repo();
    const nested = join(root, 'child');
    mkdirSync(nested);
    writeFileSync(join(nested, '.git'), text);
    expect(() => resolveWorktree(nested)).toThrow('valid Git worktree');
  }
});

test('bare, absent, malformed and symlink markers fail', () => {
  const enclosing = repo();
  const bare = join(enclosing, 'bare');
  admin(bare);
  expect(() => resolveWorktree(bare)).toThrow();
  expect(() => resolveWorktree(fixture())).toThrow();
  const root = repo();
  writeFileSync(join(root, '.git', 'HEAD'), 'invalid');
  expect(() => resolveWorktree(root)).toThrow();
  const linked = fixture();
  symlinkSync(join(root, '.git'), join(linked, '.git'));
  expect(() => resolveWorktree(linked)).toThrow();
});

test('outside Git, init works in cwd and other commands in the nearest notes folder', () => {
  const plain = fixture();
  const nested = join(plain, 'a', 'b');
  mkdirSync(nested, { recursive: true });
  expect(resolveRoot(nested, 'init')).toEqual({ root: nested, git: false });
  // No .agent/memory.json above: refused, as before.
  expect(() => resolveRoot(nested, 'use')).toThrow('valid Git worktree');
  mkdirSync(join(plain, '.agent'));
  expect(() => resolveRoot(nested, 'use')).toThrow('valid Git worktree');
  writeFileSync(join(plain, '.agent', 'memory.json'), '{}');
  expect(resolveRoot(nested, 'use')).toEqual({ root: plain, git: false });
  mkdirSync(join(plain, 'a', '.agent'));
  writeFileSync(join(plain, 'a', '.agent', 'memory.json'), '{}');
  expect(resolveRoot(nested, 'use')).toEqual({ root: join(plain, 'a'), git: false });
  // Inside Git the worktree wins, as always, even over a nearer notes folder.
  const root = repo();
  const inner = join(root, 'pkg');
  mkdirSync(join(inner, '.agent'), { recursive: true });
  writeFileSync(join(inner, '.agent', 'memory.json'), '{}');
  for (const command of ['init', 'use'] as const)
    expect(resolveRoot(inner, command)).toEqual({ root, git: true });
});

test('a bare repository and an invalid marker stay refused outside a worktree', () => {
  const bare = fixture();
  admin(bare);
  mkdirSync(join(bare, '.agent'));
  writeFileSync(join(bare, '.agent', 'memory.json'), '{}');
  for (const command of ['init', 'use'] as const) {
    expect(() => resolveRoot(bare, command)).toThrow('valid Git worktree');
    expect(() => resolveRoot(join(bare, 'refs'), command)).toThrow('valid Git worktree');
  }
  const broken = fixture();
  writeFileSync(join(broken, '.git'), 'gitdir: /missing\n');
  for (const command of ['init', 'use'] as const)
    expect(() => resolveRoot(broken, command)).toThrow('valid Git worktree');
});

test('configuration read preserves bytes and ignores unsupported fields', () => {
  const root = repo();
  mkdirSync(join(root, '.agent'));
  const path = join(root, '.agent', 'memory.json');
  const bytes = '{ "project": "custom", "embedding": {"model":"custom/model"}, "future": true }\n';
  writeFileSync(path, bytes);
  expect(readConfig(root)).toEqual({ project: 'custom', embedding: { model: 'custom/model' } });
  expect(readFileSync(path, 'utf8')).toBe(bytes);
});

test('the supported reranker is accepted under its current and its earlier ID', () => {
  // voyageai/rerank-2.5 is the legacy alias of mongodb/rerank-2.5 (until v0.1.5).
  for (const model of ['mongodb/rerank-2.5', 'voyageai/rerank-2.5'])
    expect(
      validateConfig({ project: 'p', embedding: { model: 'm' }, retrieval: { model } }),
    ).toEqual({
      project: 'p',
      embedding: { model: 'm' },
      retrieval: { model: 'mongodb/rerank-2.5' },
    });
});

test('rerank and judge models can be replaced; the legacy rerank ID reads as the default', () => {
  expect(
    validateConfig({
      project: 'p',
      embedding: { model: 'm' },
      retrieval: { model: 'cohere/rerank-v3.5' },
      judge: { model: 'openai/gpt-7' },
    }),
  ).toEqual({
    project: 'p',
    embedding: { model: 'm' },
    retrieval: { model: 'cohere/rerank-v3.5' },
    judge: { model: 'openai/gpt-7' },
  });
  const config = validateConfig({ project: 'p', embedding: { model: 'm' } });
  expect([rerankModel(config), judgeModel(config)]).toEqual([DEFAULT_RERANK_MODEL, JUDGE_MODEL]);
});

test('sources: valid folder lists are kept in order; none means the defaults', () => {
  for (const sources of [
    ['docs', 'adr'],
    ['.agent/knowledge'],
    ['notes/a b', 'notes/ä'],
    ['.agent/notes', 'gitx'],
  ])
    expect(validateConfig({ project: 'p', embedding: { model: 'm' }, sources }).sources).toEqual(
      sources,
    );
  const config = validateConfig({ project: 'p', embedding: { model: 'm' } });
  expect(config.sources).toBeUndefined();
  expect(sourcesOf(config)).toEqual(['.agent/knowledge', '.agent/decisions']);
});

test('invalid configuration values fail', () => {
  for (const value of [
    null,
    [],
    {},
    { project: 'p' },
    { project: ' ', embedding: { model: 'm' } },
    { project: 'p\ninjected', embedding: { model: 'm' } },
    { project: 'p', embedding: { model: '' } },
    { project: 'p', embedding: { model: 'm\0' } },
    { project: 'p', embedding: { model: 'm' }, retrieval: null },
    { project: 'p', embedding: { model: 'm' }, retrieval: {} },
    { project: 'p', embedding: { model: 'm' }, retrieval: { model: '' } },
    { project: 'p', embedding: { model: 'm' }, retrieval: { model: 'a\nb' } },
    { project: 'p', embedding: { model: 'm' }, retrieval: { model: 3 } },
    { project: 'p', embedding: { model: 'm' }, judge: null },
    { project: 'p', embedding: { model: 'm' }, judge: {} },
    { project: 'p', embedding: { model: 'm' }, judge: { model: ' ' } },
    { project: 'p', embedding: { model: 'm' }, judge: { model: 'x\0' } },
    { project: 'p', embedding: { model: 'm' }, retrieval: { model: 'rerank-2.5' } },
    { project: 'p', embedding: { model: 'm' }, judge: { model: 'openai/gpt 7' } },
    ...[
      null,
      'docs',
      [],
      [''],
      ['/docs'],
      ['docs/'],
      ['./docs'],
      ['docs/./adr'],
      ['docs//adr'],
      ['../docs'],
      ['docs/../adr'],
      ['docs\\adr'],
      [' docs'],
      ['.'],
      ['docs', 'docs'],
      ['docs', 'docs/adr'],
      ['docs/adr', 'docs'],
      ['.agent'],
      ['.agent/memory-vectors'],
      ['.agent/memory-vectors/v1'],
      ['.git'],
      ['.git/hooks'],
      ['.GIT'],
      ['.Agent/Memory-Vectors'],
      ['.agent/inbox'],
      ['.agent/inbox/drafts'],
      ['Docs', 'docs/api'],
      ['docs', 'DOCS'],
      [1],
    ].map((sources) => ({ project: 'p', embedding: { model: 'm' }, sources })),
  ]) {
    expect(() => validateConfig(value)).toThrow('configuration');
  }
});

test('missing, malformed and static symlink configuration paths fail', () => {
  const root = repo();
  expect(() => readConfig(root)).toThrow();
  mkdirSync(join(root, '.agent'));
  const path = join(root, '.agent', 'memory.json');
  writeFileSync(path, '{');
  expect(() => readConfig(root)).toThrow();
  rmSync(path);
  const target = join(fixture(), 'config');
  writeFileSync(target, '{"project":"p","embedding":{"model":"m"}}');
  symlinkSync(target, path);
  expect(() => readConfig(root)).toThrow();
  rmSync(join(root, '.agent'), { recursive: true });
  symlinkSync(fixture(), join(root, '.agent'));
  expect(() => readConfig(root)).toThrow();
});

test('ordinary source folders with administrative-looking names remain inside the worktree', () => {
  const root = repo();
  const source = join(root, 'fixtures');
  admin(source);
  writeFileSync(join(source, 'HEAD'), 'ordinary source text');
  expect(resolveWorktree(source)).toBe(root);
});

test('HEAD reference grammar rejects malformed names and preserves valid detached heads', () => {
  const root = repo();
  const path = join(root, '.git', 'HEAD');
  for (const name of [
    'bad..name',
    '.hidden',
    'topic.lock',
    'bad@{name',
    'bad/name.',
    'bad//name',
    'bad name',
    'bad~name',
    'bad^name',
    'bad:name',
    'bad?name',
    'bad*name',
    'bad[name',
    'bad\\name',
    'bad\x7fname',
  ]) {
    writeFileSync(path, `ref: refs/heads/${name}\n`);
    expect(() => resolveWorktree(root)).toThrow();
  }
  for (const head of ['a'.repeat(40), 'b'.repeat(64), 'ref: refs/heads/topic/subtopic']) {
    writeFileSync(path, head + '\n');
    expect(resolveWorktree(root)).toBe(root);
  }
});
