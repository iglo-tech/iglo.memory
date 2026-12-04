import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config } from '@/src/config';
import { indexPath, loadVectors, readSnapshot, saveVector } from '@/src/store';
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
export async function cli(root: string, home: string, args: string[], key?: string) {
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
 * Turns a published index into the layout v0.1.10 and earlier wrote (schema
 * 3): every vector a file in `vectors/` with its receipt, the lexical indexes
 * keyed by passage ID, and no pack. For migration tests.
 */
export function schema3Index(root: string, config: Config) {
  const snapshot = readSnapshot(root, config);
  const { vectors } = loadVectors(root, snapshot);
  for (const unit of [...snapshot.chunks, ...snapshot.items])
    saveVector(root, snapshot.profile, unit.chunkHash, vectors.get(unit.vector)!);
  const path = join(indexPath(root), 'snapshot.json');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  const { vectorPack: _pack, ...rest } = stored;
  writeFileSync(
    path,
    JSON.stringify({
      ...rest,
      schemaVersion: 3,
      lexical: JSON.parse(JSON.stringify(snapshot.lexical)),
      itemLexical: JSON.parse(JSON.stringify(snapshot.itemLexical)),
    }),
  );
  for (const name of readdirSync(indexPath(root)))
    if (name.endsWith('.pack')) unlinkSync(join(indexPath(root), name));
  return stored;
}
