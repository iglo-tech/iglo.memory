import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { sha256 } from '@/src/chunks';
import { AppError } from '@/src/errors';
import { DEFAULT_RERANK_MODEL } from '@/src/config';
import { parseExpansion } from '@/src/expansion';
import { JUDGE_SCHEMA, parseJudge, type JudgePassage } from '@/src/judge';
import { missing, readBytes, record } from '@/src/files';
import { parseRerank } from '@/src/rerank';

/**
 * A persistent, content-addressed cache for paid provider calls, applied as a
 * `fetch` wrapper. Product code above it parses the same response bytes it
 * always did, so a cache hit cannot change ranking: a hit replays the stored
 * provider body (expansion, rerank) or the stored float32 vector (embedding,
 * which the parser rounds to float32 anyway). See docs/decisions.md.
 */
export const CACHE_FORMAT = 'iglo.memory/paid-cache/v1';
export type CallKind = 'embedding' | 'expansion' | 'rerank' | 'judge';
/**
 * Per call type. `cached`: calls served from the cache (embeddings count per
 * input). `paid`: calls sent upstream. `requests`: upstream HTTP attempts,
 * retries and hedges included. `usd`: provider-reported `usage.cost` of those
 * attempts. `unknownCostRequests`: attempts without a readable cost.
 */
export type CallStats = {
  cached: number;
  paid: number;
  requests: number;
  usd: number;
  unknownCostRequests: number;
};
export type Attempt = {
  kind: CallKind;
  endpoint: string;
  payload: unknown;
  status: number | null;
  cost: number | null;
};
const KINDS: CallKind[] = ['embedding', 'expansion', 'rerank', 'judge'];
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
/**
 * Most bytes buffered for caching, per call type. Each is at least the search
 * transport's own limit (src/embedding.ts, src/expansion.ts, src/rerank.ts),
 * so a larger body passes through unread and the transport rejects it exactly
 * as it would without the cache. Embedding responses grow with their inputs.
 */
const READ_LIMIT = {
  expansion: () => 64 * 1024,
  judge: () => 64 * 1024,
  rerank: () => 2 * 1024 * 1024,
  embedding: (inputs: number) => Math.max(512 * 1024, inputs * 128 * 1024),
};
const emptyStats = (): CallStats => ({
  cached: 0,
  paid: 0,
  requests: 0,
  usd: 0,
  unknownCostRequests: 0,
});

/**
 * `IGLO_MEMORY_CACHE=off` disables the cache; `IGLO_MEMORY_CACHE_DIR` moves it.
 * Otherwise it lives in the user cache directory, outside every worktree.
 */
export function cacheDirectory(
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
  os = platform(),
): string | null {
  const mode = env.IGLO_MEMORY_CACHE;
  if (mode !== undefined && mode !== '' && mode !== 'on' && mode !== 'off')
    throw new AppError('SETTING_INVALID');
  if (mode === 'off') return null;
  const override = env.IGLO_MEMORY_CACHE_DIR;
  if (override !== undefined && override !== '') {
    if (!isAbsolute(override) || override.includes('\0')) throw new AppError('SETTING_INVALID');
    return override;
  }
  const xdg = env.XDG_CACHE_HOME;
  if (xdg && isAbsolute(xdg)) return join(xdg, 'iglo.memory');
  if (os === 'darwin') return join(home, 'Library', 'Caches', 'iglo.memory');
  if (os === 'win32') {
    const local = env.LOCALAPPDATA;
    return join(local && isAbsolute(local) ? local : join(home, 'AppData', 'Local'), 'iglo.memory');
  }
  return join(home, '.cache', 'iglo.memory');
}

/** Rounds away float noise from summed provider costs. */
export const usd = (value: number) => Math.round(value * 1e12) / 1e12;
export type StatsMark = Record<CallKind, CallStats>;
/** Spending and cached or paid calls per call type since `mark`, for command output. */
export function costSince(cache: PaidCache, mark: StatsMark) {
  const delta = (kind: CallKind, key: keyof CallStats) => cache.stats[kind][key] - mark[kind][key];
  return {
    spentUsd: usd(KINDS.reduce((sum, kind) => sum + delta(kind, 'usd'), 0)),
    unknownCostRequests: KINDS.reduce((sum, kind) => sum + delta(kind, 'unknownCostRequests'), 0),
    calls: Object.fromEntries(
      KINDS.map((kind) => [
        kind,
        {
          cached: delta(kind, 'cached'),
          paid: delta(kind, 'paid'),
          requests: delta(kind, 'requests'),
          spentUsd: usd(delta(kind, 'usd')),
        },
      ]),
    ) as Record<CallKind, { cached: number; paid: number; requests: number; spentUsd: number }>,
  };
}

export const costOf = (body: unknown): number | null => {
  const cost = record(body) && record(body.usage) ? body.usage.cost : undefined;
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null;
};
const hashOf = (text: string) => sha256(text);
const json = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const replay = (text: string) =>
  new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } });

/** Whether a chat response may be stored, for calls the product does not make. */
export type ChatContract = (value: unknown, body: Record<string, unknown>) => boolean;

type Entry = { header: Record<string, unknown>; payload: Buffer };

export class PaidCache {
  readonly stats: Record<CallKind, CallStats> = {
    embedding: emptyStats(),
    expansion: emptyStats(),
    rerank: emptyStats(),
    judge: emptyStats(),
  };
  /** Entries that failed validation on read; each was treated as a miss. */
  corrupt = 0;
  writeFailures = 0;
  private writable: boolean;

  /**
   * `directory: null` meters calls without caching them. `chat` is for
   * evaluation scripts only: every chat call through this instance is then
   * their own, counted and stored as `judge` when `chat` accepts the response.
   */
  constructor(
    readonly directory: string | null,
    private readonly chat?: ChatContract,
  ) {
    this.writable = directory !== null;
  }

  /** A copy of the counters, to report one command's share of a shared cache. */
  mark(): StatsMark {
    return structuredClone(this.stats);
  }

  private path(kind: string, parts: unknown[]) {
    const key = hashOf(JSON.stringify([CACHE_FORMAT, kind, ...parts]));
    return join(this.directory!, 'v1', kind, key.slice(0, 2), key);
  }

  private read(kind: string, parts: unknown[]): Entry | undefined {
    if (this.directory === null) return undefined;
    let bytes: Buffer;
    try {
      bytes = readBytes(this.path(kind, parts));
    } catch (error) {
      if (!missing(error)) this.corrupt++;
      return undefined;
    }
    try {
      const newline = bytes.indexOf(10);
      if (newline < 0) throw new Error('No header');
      const header = JSON.parse(bytes.subarray(0, newline).toString('utf8')) as unknown;
      const payload = bytes.subarray(newline + 1);
      if (
        !record(header) ||
        header.format !== CACHE_FORMAT ||
        header.kind !== kind ||
        JSON.stringify(header.key) !== JSON.stringify(parts) ||
        header.bytes !== payload.length ||
        header.sha256 !== sha256(payload)
      )
        throw new Error('Invalid entry');
      return { header, payload };
    } catch {
      this.corrupt++;
      return undefined;
    }
  }

  /** Atomic and durable: written to a temporary file, synced, renamed, directory synced. */
  private write(kind: string, parts: unknown[], payload: Uint8Array, extra: object) {
    if (!this.writable) return;
    const path = this.path(kind, parts);
    const header = JSON.stringify({
      format: CACHE_FORMAT,
      kind,
      key: parts,
      bytes: payload.length,
      sha256: sha256(payload),
      ...extra,
    });
    const temporary = join(dirname(path), `.tmp-${crypto.randomUUID()}`);
    let created = false;
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if (!lstatSync(dirname(path)).isDirectory()) throw new Error('Invalid cache directory');
      const fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      created = true;
      try {
        writeFileSync(fd, Buffer.concat([Buffer.from(header + '\n'), payload]));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
      created = false;
      const directory = openSync(dirname(path), constants.O_RDONLY);
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } catch {
      // The cache is an optimization: a failed write never fails the call.
      this.writeFailures++;
      if (this.writeFailures >= 8) this.writable = false;
    } finally {
      if (created) {
        try {
          unlinkSync(temporary);
        } catch {
          /* Keep the original outcome. */
        }
      }
    }
  }

  private chatKind(body: Record<string, unknown>) {
    return this.chat ? 'judge' : chatKind(body);
  }

  private embeddingKey(origin: string, model: string, dimensions: number | null, input: string) {
    return [origin, model, dimensions, hashOf(input)];
  }

  /** A stored vector for this input, or undefined; `expected` rejects other lengths. */
  readVector(
    model: string,
    dimensions: number | null,
    input: string,
    expected?: number,
    origin = 'https://openrouter.ai',
  ): number[] | undefined {
    const entry = this.read('embedding', this.embeddingKey(origin, model, dimensions, input));
    if (!entry || entry.payload.length % 4 || !entry.payload.length) {
      if (entry) this.corrupt++;
      return undefined;
    }
    const vector: number[] = [];
    for (let offset = 0; offset < entry.payload.length; offset += 4)
      vector.push(entry.payload.readFloatLE(offset));
    if (!vector.every(Number.isFinite) || !vector.some((v) => v !== 0)) {
      this.corrupt++;
      return undefined;
    }
    if (dimensions !== null && vector.length !== dimensions) return undefined;
    if (expected !== undefined && vector.length !== expected) return undefined;
    return vector;
  }

  private writeVector(
    origin: string,
    model: string,
    dimensions: number | null,
    input: string,
    vector: number[],
  ) {
    const bytes = Buffer.alloc(vector.length * 4);
    vector.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
    this.write('embedding', this.embeddingKey(origin, model, dimensions, input), bytes, {
      dimensions: vector.length,
    });
  }

  /**
   * The stored response body for this request, or undefined when it would be
   * sent upstream. Reads only; counts nothing. For a preflight estimate.
   */
  lookup(url: string, body: Record<string, unknown>): string | undefined {
    const target = new URL(url);
    const path = target.pathname;
    if (path.endsWith('/embeddings')) {
      const inputs = body.input;
      const dimensions = (body.dimensions ?? null) as number | null;
      if (!Array.isArray(inputs) || typeof body.model !== 'string') return undefined;
      for (const input of inputs)
        if (
          typeof input !== 'string' ||
          !this.readVector(body.model, dimensions, input, undefined, target.origin)
        )
          return undefined;
      return '';
    }
    const kind = path.endsWith('/chat/completions')
      ? this.chatKind(body)
      : path.endsWith('/rerank')
        ? 'rerank'
        : undefined;
    const key = kind === 'rerank' ? rerankKey(body) : kind ? chatKey(body) : null;
    if (!kind || !key) return undefined;
    return this.read(kind, [target.origin, ...key])?.payload.toString('utf8');
  }

  /**
   * Wraps `upstream`. Provider POSTs to /embeddings, /chat/completions and
   * /rerank are answered from the cache when possible and metered otherwise.
   * Everything else passes through untouched.
   */
  fetch(upstream: typeof fetch = fetch, onAttempt?: (attempt: Attempt) => void): typeof fetch {
    const call = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const target = typeof url === 'string' || url instanceof URL ? new URL(String(url)) : null;
      const body = typeof init?.body === 'string' ? json(init.body) : undefined;
      if (!target || init?.method !== 'POST' || !record(body) || typeof body.model !== 'string')
        return upstream(url, init);
      const path = target.pathname;
      if (path.endsWith('/embeddings'))
        return this.embeddings(upstream, target, init!, body, onAttempt);
      if (path.endsWith('/chat/completions')) {
        const kind = this.chatKind(body);
        return this.whole(
          kind,
          upstream,
          target,
          init!,
          body,
          chatKey(body),
          (value) =>
            this.chat
              ? this.chat(value, body)
              : kind === 'judge'
                ? judgeValid(value, body)
                : expansionValid(value, body),
          onAttempt,
        );
      }
      if (path.endsWith('/rerank'))
        return this.whole(
          'rerank',
          upstream,
          target,
          init!,
          body,
          rerankKey(body),
          (value) => rerankValid(value, body),
          onAttempt,
        );
      return upstream(url, init);
    };
    return Object.assign(call, { preconnect: upstream.preconnect });
  }

  /** One metered upstream attempt; returns the body text of a 200 response, else the response. */
  private async attempt(
    kind: CallKind,
    upstream: typeof fetch,
    target: URL,
    init: RequestInit,
    payload: unknown,
    onAttempt?: (attempt: Attempt) => void,
  ): Promise<{ text: string; value: unknown; response: Response } | { response: Response }> {
    const inputs = record(payload) && Array.isArray(payload.input) ? payload.input.length : 1;
    const limit = Math.min(MAX_RESPONSE_BYTES, READ_LIMIT[kind](inputs));
    const stats = this.stats[kind];
    stats.requests++;
    const report = (status: number | null, cost: number | null) => {
      if (cost === null) stats.unknownCostRequests++;
      else stats.usd += cost;
      onAttempt?.({ kind, endpoint: target.href, payload, status, cost });
    };
    let response: Response;
    try {
      response = await upstream(target.href, init);
    } catch (error) {
      report(null, null);
      throw error;
    }
    const declared = Number(response.headers.get('Content-Length') ?? 0);
    if (!response.ok || declared > limit) {
      report(response.status, null);
      return { response };
    }
    let read: Awaited<ReturnType<typeof readUpTo>>;
    try {
      read = await readUpTo(response, limit);
    } catch (error) {
      report(response.status, null);
      throw error;
    }
    if ('response' in read) {
      // Over the limit: not cached, and handed on unchanged for the caller's limit.
      report(response.status, null);
      return read;
    }
    const { text } = read;
    const value = json(text);
    report(response.status, costOf(value));
    return {
      text,
      value,
      response: new Response(text, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      }),
    };
  }

  private async whole(
    kind: CallKind,
    upstream: typeof fetch,
    target: URL,
    init: RequestInit,
    body: Record<string, unknown>,
    key: unknown[] | null,
    valid: (value: unknown) => boolean,
    onAttempt?: (attempt: Attempt) => void,
  ) {
    const parts = key && [target.origin, ...key];
    const entry = parts && this.read(kind, parts);
    if (entry) {
      this.stats[kind].cached++;
      return replay(entry.payload.toString('utf8'));
    }
    this.stats[kind].paid++;
    const result = await this.attempt(kind, upstream, target, init, body, onAttempt);
    if ('text' in result && parts && valid(result.value))
      this.write(kind, parts, Buffer.from(result.text), { cost: costOf(result.value) });
    return result.response;
  }

  private async embeddings(
    upstream: typeof fetch,
    target: URL,
    init: RequestInit,
    body: Record<string, unknown>,
    onAttempt?: (attempt: Attempt) => void,
  ) {
    const stats = this.stats.embedding;
    const inputs = body.input;
    const dimensions = body.dimensions ?? null;
    const model = body.model as string;
    if (
      !Array.isArray(inputs) ||
      !inputs.length ||
      !inputs.every((input) => typeof input === 'string' && input.length) ||
      body.encoding_format !== 'float' ||
      (dimensions !== null && !(Number.isSafeInteger(dimensions) && (dimensions as number) > 0))
    ) {
      stats.paid++;
      return (await this.attempt('embedding', upstream, target, init, body, onAttempt)).response;
    }
    const texts = inputs as string[];
    const dims = dimensions as number | null;
    const vectors = new Map<string, number[]>();
    for (const text of texts) {
      if (vectors.has(text)) continue;
      const vector = this.readVector(model, dims, text, undefined, target.origin);
      if (vector) vectors.set(text, vector);
    }
    const missingTexts = [...new Set(texts.filter((text) => !vectors.has(text)))];
    stats.cached += texts.length - texts.filter((text) => !vectors.has(text)).length;
    let cost: number | null = 0;
    if (missingTexts.length) {
      stats.paid += missingTexts.length;
      // A cold request with no duplicates goes out byte for byte as the caller built it.
      const unchanged = missingTexts.length === texts.length;
      const payload = unchanged ? body : { ...body, input: missingTexts };
      const result = await this.attempt(
        'embedding',
        upstream,
        target,
        unchanged ? init : { ...init, body: JSON.stringify(payload) },
        payload,
        onAttempt,
      );
      if (!('text' in result)) return result.response;
      const fetched = embeddingVectors(result.value, missingTexts.length, dims);
      if (!fetched) return result.response;
      missingTexts.forEach((text, index) => {
        const vector = fetched[index]!.map((value) => Math.fround(value));
        this.writeVector(target.origin, model, dims, text, vector);
        vectors.set(text, vector);
      });
      if (unchanged) return result.response;
      cost = costOf(result.value);
    }
    return replay(
      JSON.stringify({
        object: 'list',
        data: texts.map((text, index) => ({
          object: 'embedding',
          index,
          embedding: vectors.get(text),
        })),
        model,
        usage: { cost, cached_inputs: texts.length - missingTexts.length },
      }),
    );
  }
}

/** Vectors by response index, or null when the response is not cacheable. */
function embeddingVectors(
  value: unknown,
  count: number,
  dimensions: number | null,
): number[][] | null {
  if (!record(value) || Object.hasOwn(value, 'error') || !Array.isArray(value.data)) return null;
  if (value.data.length !== count) return null;
  const vectors: (number[] | undefined)[] = Array.from({ length: count });
  let length = dimensions;
  for (const item of value.data as unknown[]) {
    if (!record(item) || !Number.isSafeInteger(item.index)) return null;
    const index = item.index as number;
    const vector = item.embedding;
    if (
      index < 0 ||
      index >= count ||
      vectors[index] ||
      !Array.isArray(vector) ||
      !vector.length ||
      (length !== null && vector.length !== length) ||
      !vector.every((v: unknown) => typeof v === 'number' && Number.isFinite(v)) ||
      !vector.some((v: number) => Math.fround(v) !== 0) ||
      !vector.every((v: number) => Number.isFinite(Math.fround(v)))
    )
      return null;
    length = vector.length;
    vectors[index] = vector as number[];
  }
  return vectors as number[][];
}

/**
 * Key for an LLM call: the hash of the user messages is the input; the hash of
 * everything else (system prompt, schema, model parameters) is the prompt
 * version, so any prompt or contract change is a miss.
 */
function chatKey(body: Record<string, unknown>): unknown[] | null {
  if (!Array.isArray(body.messages)) return null;
  const messages = body.messages as unknown[];
  if (!messages.every((m) => record(m) && typeof m.role === 'string')) return null;
  const user = messages.flatMap((m) => ((m as { role: string }).role === 'user' ? [m] : []));
  const template = {
    ...body,
    messages: messages.map((m) =>
      (m as { role: string }).role === 'user' ? { ...(m as object), content: null } : m,
    ),
  };
  return [
    body.model,
    hashOf(JSON.stringify(template)),
    hashOf(JSON.stringify(user.map((m) => (m as { content: unknown }).content))),
  ];
}
/**
 * Only a response the product's own parser accepts is stored: a cached reply
 * that search would reject would fail that question on every later call.
 */
function expansionValid(value: unknown, body: Record<string, unknown>) {
  const user = (body.messages as { role: string; content: unknown }[]).filter(
    (message) => message.role === 'user',
  );
  if (user.length !== 1 || typeof user[0]!.content !== 'string') return false;
  try {
    parseExpansion(value, user[0]!.content, body.model as string);
    return true;
  } catch {
    return false;
  }
}
/** A chat call is the answer judge when it asks for the judge's schema, else an expansion. */
function chatKind(body: Record<string, unknown>): 'judge' | 'expansion' {
  const format = body.response_format;
  return record(format) && record(format.json_schema) && format.json_schema.name === JUDGE_SCHEMA
    ? 'judge'
    : 'expansion';
}
/** As for expansions: only a reply the judge's own parser accepts is stored. */
function judgeValid(value: unknown, body: Record<string, unknown>) {
  const user = (body.messages as { role: string; content: unknown }[]).filter(
    (message) => message.role === 'user',
  );
  if (user.length !== 1 || typeof user[0]!.content !== 'string') return false;
  try {
    const input: unknown = JSON.parse(user[0]!.content);
    if (!record(input) || !Array.isArray(input.passages)) return false;
    parseJudge(value, input.passages as JudgePassage[], body.model as string);
    return true;
  } catch {
    return false;
  }
}
function rerankKey(body: Record<string, unknown>): unknown[] | null {
  const { query, documents, ...rest } = body;
  if (
    typeof query !== 'string' ||
    !Array.isArray(documents) ||
    !documents.every((d) => typeof d === 'string')
  )
    return null;
  return [
    body.model,
    hashOf(query),
    (documents as string[]).map(hashOf),
    hashOf(JSON.stringify(rest)),
  ];
}
function rerankValid(value: unknown, body: Record<string, unknown>) {
  try {
    // Another model is an evaluation variant (src/rerank.ts); the product's is the default.
    const model = body.model as string;
    parseRerank(value, body.documents as string[], model, model !== DEFAULT_RERANK_MODEL);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads at most `limit` bytes. A longer body is returned as a response that
 * replays what was read, then streams the rest unread.
 */
async function readUpTo(
  response: Response,
  limit: number,
): Promise<{ text: string } | { response: Response }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: '' };
  const parts: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    parts.push(part.value);
    length += part.value.byteLength;
    if (length > limit) {
      const rest = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const read of parts) controller.enqueue(read);
        },
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      return {
        response: new Response(rest, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        }),
      };
    }
  }
  return { text: Buffer.concat(parts).toString('utf8') };
}
