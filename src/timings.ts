/**
 * Stage timings for performance work. With `IGLO_MEMORY_TIMINGS=1`, a command
 * writes one JSON line to stderr: each stage's start and end in milliseconds
 * since the process started (`performance.now()`), in the order the stages
 * began. Stages overlap when work runs concurrently (the query embedding
 * request and index loading). Off by default; stdout is never touched.
 */
const enabled = process.env.IGLO_MEMORY_TIMINGS === '1';
const stages: { stage: string; start: number; end: number }[] = [];
const round = (ms: number) => Math.round(ms * 10) / 10;

/** Records a stage that has already ended. */
export function record(stage: string, start: number, end: number) {
  if (enabled) stages.push({ stage, start, end });
}

/** Starts a stage; the returned function ends it. */
export function begin(stage: string): () => void {
  if (!enabled) return () => {};
  const start = performance.now();
  return () => {
    stages.push({ stage, start, end: performance.now() });
  };
}

/** Times a synchronous stage. */
export function timed<T>(stage: string, operation: () => T): T {
  if (!enabled) return operation();
  const end = begin(stage);
  try {
    return operation();
  } finally {
    end();
  }
}

/** Times an asynchronous stage. */
export async function timedAsync<T>(stage: string, operation: () => Promise<T>): Promise<T> {
  if (!enabled) return operation();
  const end = begin(stage);
  try {
    return await operation();
  } finally {
    end();
  }
}

/** Writes the timings to stderr, once, when enabled. */
export function reportTimings(extra: Record<string, unknown> = {}) {
  if (!enabled) return;
  const sorted = stages.toSorted((a, b) => a.start - b.start);
  process.stderr.write(
    JSON.stringify({
      timings: sorted.map(({ stage, start, end }) => ({
        stage,
        start: round(start),
        ms: round(end - start),
      })),
      totalMs: round(performance.now()),
      ...extra,
    }) + '\n',
  );
}
