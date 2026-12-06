// Shared fixtures for the committed vector store tests (src/vectors.ts).
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scanSources, sha256 } from '@/src/chunks';
import type { Config } from '@/src/config';
import { activeProfile, profileShort, vectorKey } from '@/src/vectors';
import { repository } from '@/test/helpers';

export const QWEN: Config = { project: 'v1', embedding: { model: 'qwen/qwen3-embedding-8b' } };
export const SMALL: Config = {
  project: 'v1',
  embedding: { model: 'openai/text-embedding-3-small' },
};

/** A repository with these notes (paths relative to the repository) and configuration. */
export function notes(files: Record<string, string>, config: Config = QWEN, roots = true) {
  const root = repository();
  mkdirSync(join(root, '.agent'), { recursive: true });
  if (roots) {
    mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
    mkdirSync(join(root, '.agent/decisions'), { recursive: true });
  }
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** A deterministic, nonzero vector for a text. */
export function vectorFor(text: string, dimensions = 4096, salt = ''): number[] {
  const seed = Buffer.from(sha256(salt + text), 'hex');
  return Array.from(
    { length: dimensions },
    (_, i) => ((seed[i % 32]! + i * 7) % 251) / 251 - 0.5 + 1e-3,
  );
}

/** An embedding function stub that records its calls. */
export function embedder(dimensions = 4096, salt = '') {
  const calls: string[][] = [];
  const embedding = async (inputs: string[]) => {
    calls.push(inputs);
    return inputs.map((input) => vectorFor(input, dimensions, salt));
  };
  return { calls, embedding };
}

/**
 * A fetch stub for the provider: embeddings answered with `vectorFor`, each
 * request recorded; `respond` may replace a reply.
 */
export function provider(
  dimensions = 4096,
  respond?: (
    inputs: string[],
    call: number,
  ) => Response | undefined | Promise<Response | undefined>,
) {
  const sent: string[][] = [];
  const request = async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (!path.endsWith('/embeddings')) throw new Error('unexpected ' + path);
    const input = JSON.parse(String(init?.body)).input as string[];
    sent.push(input);
    const replaced = await respond?.(input, sent.length);
    if (replaced) return replaced;
    return Response.json({
      data: input.map((text, index) => ({ index, embedding: vectorFor(text, dimensions) })),
      usage: { cost: input.length * 1e-7 },
    });
  };
  return { sent, fetch: Object.assign(request, { preconnect: fetch.preconnect }) };
}

/** Search options with every stage after retrieval stubbed. */
export const quiet = {
  expansion: null,
  reranking: async (_query: string, documents: string[]) =>
    documents.map((_, index) => ({ index, score: 0.9 - index * 0.001 })),
  judging: null,
};

/** The vector keys of the notes as they are now, by unit text. */
export function keysOf(root: string, config: Config = QWEN) {
  const profile = activeProfile(config.embedding.model);
  const scanned = scanSources(root, config.project, config.embedding.model);
  return [...scanned.chunks, ...scanned.items].map((unit) => ({
    unit,
    key: vectorKey(profile, unit.chunkHash),
  }));
}
export const profileFolder = (root: string, config: Config = QWEN) =>
  join(root, '.agent/memory-vectors/v1', profileShort(activeProfile(config.embedding.model)));
export const relativeProfile = (config: Config = QWEN) =>
  '.agent/memory-vectors/v1/' + profileShort(activeProfile(config.embedding.model));

/** Every file under `.agent/memory-vectors`, relative to the repository. */
export function storeFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (relative: string) => {
    let names: string[];
    try {
      names = readdirSync(join(root, relative));
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const path = `${relative}/${name}`;
      if (lstatSync(join(root, path)).isDirectory()) walk(path);
      else found.push(path);
    }
  };
  walk('.agent/memory-vectors');
  return found;
}

/** Each path in the tree (but `.git`) with its type, size, times and content digest. */
export function treeState(root: string): Record<string, string> {
  const state: Record<string, string> = {};
  const walk = (relative: string) => {
    for (const name of readdirSync(join(root, relative)).sort()) {
      if (!relative && name === '.git') continue;
      const path = relative ? `${relative}/${name}` : name;
      const stat = lstatSync(join(root, path), { bigint: true });
      const digest = stat.isFile() ? sha256(readFileSync(join(root, path))) : '';
      state[path] = [stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, digest].join(' ');
      if (stat.isDirectory()) walk(path);
    }
  };
  walk('');
  return state;
}

/** Bytes of a float32 little-endian vector. */
export function f32(values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  return bytes;
}
/** Writes a vector file for `key` with these bytes, named by their digest (or `vh8`). */
export function plant(root: string, key: string, bytes: Buffer, config = QWEN, vh8?: string) {
  const folder = join(profileFolder(root, config), key.slice(0, 2));
  mkdirSync(folder, { recursive: true });
  const name = `${key}.${vh8 ?? sha256(bytes).slice(0, 8)}.f32`;
  writeFileSync(join(folder, name), bytes);
  return `${relativeProfile(config)}/${key.slice(0, 2)}/${name}`;
}
