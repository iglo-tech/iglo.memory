import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from '@/scripts/retrieval-eval/corpus';

/**
 * A fingerprint of a prepared repository's index. The product's committed
 * vector store (`.agent/memory-vectors`) is fingerprinted by its sorted
 * relative file paths: vector file names carry their content's digest
 * (src/vectors.ts). A system that still writes the v0.1.x index (the stock
 * baseline) is fingerprinted by its `snapshot.json` bytes, as before.
 */
export function indexFingerprint(root: string): string {
  const store = join(root, '.agent', 'memory-vectors');
  if (!existsSync(store))
    return hash(readFileSync(join(root, '.agent', 'memory-index', 'snapshot.json')));
  const names = (readdirSync(store, { recursive: true }) as string[])
    .map((name) => name.split('\\').join('/'))
    .sort();
  return hash(new TextEncoder().encode(names.join('\n')));
}
