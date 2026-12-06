import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config } from '@/src/config';
import { formattedInput, scanSources, sha256, type Chunk } from '@/src/chunks';
import { buildLexical, encodeLexical, itemLexicalView } from '@/src/lexical';
import { indexPath, packOrder, vectorName } from '@/src/legacy-index';
import { floatBytes, profileFor } from '@/src/store';
const fixtures: string[] = [];
export function fixture() {
  // Physical path: macOS /tmp is a symlink, and credential storage rejects symlinked ancestors.
  const root = mkdtempSync(join(realpathSync('/tmp'), 'iglo-test-'));
  fixtures.push(root);
  return root;
}
export function repository() {
  const root = fixture();
  mkdirSync(join(root, '.git', 'objects'), { recursive: true });
  mkdirSync(join(root, '.git', 'refs'));
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return root;
}
export function cleanup() {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
}
export async function cli(
  root: string,
  home: string,
  args: string[],
  key?: string,
  extraEnv: Record<string, string> = {},
) {
  const config = join(home, 'trusted.toml');
  await Bun.write(config, '');
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    OPENROUTER_API_KEY: key,
    // The paid-call cache must stay inside the fixture home.
    XDG_CACHE_HOME: undefined,
    IGLO_MEMORY_CACHE_DIR: undefined,
    IGLO_MEMORY_CACHE: undefined,
    IGLO_MEMORY_PREPARE_MAX_USD: undefined,
    IGLO_MEMORY_AUTO_EMBED_CAP_USD: undefined,
    ...extraEnv,
  };
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      '--no-install',
      `--config=${config}`,
      resolve('src/cli.ts'),
      ...args,
    ],
    { cwd: root, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { value: JSON.parse(stdout), stdout, stderr, exit };
}
/**
 * Writes the index v0.1.19 published (`.agent/memory-index/`, snapshot schema
 * 4 with one packed vector file) for the notes as they are now, with
 * `vectorFor` as the embedding of each unit's input; `dimensions` is the
 * snapshot profile's. For migration tests: nothing else writes that format.
 */
export function legacyIndex(
  root: string,
  config: Config,
  vectorFor: (input: string) => number[],
  dimensions?: number,
) {
  const model = config.embedding.model;
  const sources = scanSources(root, config.project, model);
  const vectors = new Map<string, Float32Array>();
  const length = dimensions ?? vectorFor('probe').length;
  const profile = profileFor(model, length);
  const stored = <T extends Chunk>(unit: T) => {
    const values = Float32Array.from(vectorFor(formattedInput(config.project, unit, model)));
    const vector = vectorName(profile, unit.chunkHash);
    vectors.set(vector, values);
    return { ...unit, vector, vectorHash: 'sha256:' + sha256(floatBytes(values)) };
  };
  const chunks = sources.chunks.map(stored);
  const items = sources.items.map(stored);
  const names = packOrder({ chunks, items });
  const pack = new Float32Array(names.length * length);
  names.forEach((name, slot) => pack.set(vectors.get(name)!, slot * length));
  const bytes = floatBytes(pack);
  const checksum = Bun.hash.xxHash3(bytes).toString(16).padStart(16, '0');
  mkdirSync(join(indexPath(root), 'vectors'), { recursive: true });
  writeFileSync(join(indexPath(root), `vectors-${checksum}.pack`), bytes);
  writeFileSync(
    join(indexPath(root), 'snapshot.json'),
    JSON.stringify({
      schemaVersion: 4,
      project: config.project,
      preparedAt: '2026-12-01T12:00:00.000Z',
      profile,
      documents: sources.sources.length,
      chunks,
      items: items.map(({ passageId, vector, vectorHash }) => ({ passageId, vector, vectorHash })),
      sources: sources.sources,
      lexical: encodeLexical(buildLexical(sources.chunks), sources.chunks),
      itemLexical: encodeLexical(buildLexical(sources.items.map(itemLexicalView)), sources.items),
      vectorPack: { checksum: 'xxh3:' + checksum, count: names.length },
    }) + '\n',
  );
  return { chunks, items };
}
