// Deterministic provider replay for the byte-identity test (test/replay.test.ts).
// Every response is a pure function of its request, so two runs that send the same
// requests see the same bytes. The golden file (test/fixtures/replay.json) was
// written by `legacyReplay` on v0.1.2 (cf29a2e), before the paid-call cache
// existed; its searches were rewritten when the lexical leg changed.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setSystemTime } from 'bun:test';
import { readConfig } from '@/src/config';
import { embed } from '@/src/embedding';
import { expand } from '@/src/expansion';
import { prepare } from '@/src/prepare';
import { rerank } from '@/src/rerank';
import { search } from '@/src/search';
import { indexPath, SCANNER } from '@/src/store';

export const REPLAY_QUERIES = [
  'How are refresh tokens rotated?',
  'What does the `--frozen` flag do in the lockfile workflow?',
  'Which port does the staging server listen on?',
  'Why was SQLite rejected for the index?',
  'Gdzie są zapisywane klucze API?',
  'retry budget for webhook delivery',
];

const paragraph = (topic: string, n: number) =>
  `The ${topic} section ${n} explains configuration, failure handling and the reasons ` +
  `behind each default. Operators tune ${topic} limits per environment, and the ` +
  `service logs every change with a request identifier for later audits.\n`;

export const REPLAY_DOCUMENTS: Record<string, string> = {
  '.agent/knowledge/auth.md':
    '# Authentication\n\n## Refresh token rotation\n\nRefresh tokens are rotated after every successful refresh. The old token is revoked at once.\n\n## API keys\n\nAPI keys are stored in `~/.config/app/credentials.json` with owner-only permissions.\n',
  '.agent/knowledge/lockfile.md':
    '# Lockfile workflow\n\nRun `uv lock --frozen` to fail instead of updating the lockfile. The `--frozen` flag never resolves again.\n\n```sh\nuv lock --frozen\n```\n',
  '.agent/knowledge/deploy.md':
    '# Deploy\n\nStaging listens on port 8443 behind the proxy. Production uses port 443.\n\n## Webhooks\n\nWebhook delivery retries five times with exponential backoff, then gives up.\n',
  '.agent/decisions/storage.md':
    '# Storage decision\n\nWe rejected SQLite for the index because JSON snapshots are atomic to publish and easy to inspect.\n',
  // Long enough that the chunker must split it into many passages.
  '.agent/knowledge/operations.md':
    '# Operations\n\n' +
    Array.from(
      { length: 120 },
      (_, i) => `## Topic ${i}\n\n${paragraph(`topic-${i}`, i)}${paragraph('rollout', i)}`,
    ).join('\n'),
};

export function writeReplayRepository(root: string) {
  for (const [path, text] of Object.entries(REPLAY_DOCUMENTS)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  writeFileSync(
    join(root, '.agent/memory.json'),
    JSON.stringify({ project: 'replay', embedding: { model: 'qwen/qwen3-embedding-8b' } }) + '\n',
  );
}

const digest = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest();
/** Doubles in [-0.05, 0.05), deliberately not float32-exact, from a hash stream. */
function vectorFor(text: string, dimensions = 4096): number[] {
  const values: number[] = [];
  for (let block = 0; values.length < dimensions; block++) {
    const bytes = digest(`${block}:${text}`);
    for (let i = 0; i + 4 <= bytes.length && values.length < dimensions; i += 4)
      values.push((bytes.readUInt32LE(i) / 2 ** 32 - 0.5) / 10 + 1e-12 * i);
  }
  return values;
}
const unit = (text: string) => digest(text).readUInt32LE(0) / 2 ** 32;

export type ReplayProvider = { fetch: typeof fetch; calls: string[] };
/** A provider whose every response is a pure function of the request body. */
export function replayProvider(): ReplayProvider {
  const calls: string[] = [];
  const request = async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    const body = JSON.parse(String(init?.body));
    if (path.endsWith('/embeddings'))
      return Response.json({
        object: 'list',
        data: (body.input as string[]).map((text, index) => ({
          object: 'embedding',
          index,
          embedding: vectorFor(text),
        })),
        model: body.model,
        usage: { prompt_tokens: 7, total_tokens: 7, cost: 0.0000011 },
      });
    if (path.endsWith('/chat/completions')) {
      const query = body.messages[1].content as string;
      const content = JSON.stringify({
        lex: [`${query} reference`],
        vec: [`Explain ${query}`, `Documentation that covers ${query}`],
        hyde: unit(query) < 0.5 ? [`Documentation describing ${query}`] : [],
      });
      return Response.json({
        id: 'gen-replay',
        object: 'chat.completion',
        model: body.model,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content, refusal: null },
          },
        ],
        usage: { prompt_tokens: 444, completion_tokens: 60, total_tokens: 504, cost: 0.000123 },
      });
    }
    if (path.endsWith('/rerank'))
      return Response.json({
        object: 'list',
        model: body.model,
        results: (body.documents as string[])
          .map((text, index) => ({
            index,
            relevance_score: unit(`${body.query}\u0000${text}`),
            document: { text },
          }))
          .sort((a, b) => b.relevance_score - a.relevance_score),
        usage: { total_tokens: 1000, cost: 0.00005 },
      });
    return new Response('not found', { status: 404 });
  };
  return { fetch: Object.assign(request, { preconnect: fetch.preconnect }), calls };
}

/**
 * The SHA-256 of the published snapshot as an earlier build would have written
 * it: without `scanner` and the sources' file statuses, which vary with the
 * version and the machine (docs/decisions.md, "Skip re-reading unchanged
 * files"). The rest of the bytes are compared as written.
 */
export function snapshotDigest(root: string) {
  const text = readFileSync(join(indexPath(root), 'snapshot.json'), 'utf8');
  const { scanner, ...snapshot } = JSON.parse(text) as Record<string, unknown> & {
    sources: Record<string, unknown>[];
  };
  if (scanner !== SCANNER) throw new Error('Unexpected scanner');
  snapshot.sources = snapshot.sources.map(({ stat: _stat, ...source }) => source);
  const stored = JSON.stringify(snapshot) + '\n';
  return new Bun.CryptoHasher('sha256').update(stored).digest('hex');
}

export const REPLAY_TIME = new Date('2026-12-01T12:00:00.000Z');

/** The v0.1.2 call shape: provider functions injected, no cache. */
export async function legacyReplay(root: string, provider: ReplayProvider) {
  setSystemTime(REPLAY_TIME);
  try {
    const config = readConfig(root);
    const prepared = await prepare(
      root,
      config,
      (inputs, model, key, dimensions) => embed(inputs, model, key, dimensions, provider.fetch),
      () => 'replay-key',
    );
    const searches: { query: string; output: string }[] = [];
    for (const query of REPLAY_QUERIES) {
      const result = await search(
        root,
        config,
        query,
        (inputs, model, key, dimensions, _request, _sleep, options) =>
          embed(inputs, model, key, dimensions, provider.fetch, undefined, options),
        () => 'replay-key',
        {
          expansion: (q, key, options) => expand(q, key, options, provider.fetch),
          reranking: (q, documents, model, key, options) =>
            rerank(q, documents, model, key, options, provider.fetch),
        },
      );
      searches.push({ query, output: JSON.stringify(result) });
    }
    return {
      prepare: JSON.stringify(prepared),
      snapshot: snapshotDigest(root),
      searches,
    };
  } finally {
    setSystemTime();
  }
}
