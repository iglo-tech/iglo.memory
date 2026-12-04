import { AppError } from '@/src/errors';
import type { Config } from '@/src/config';
import { withIndexLock } from '@/src/lock';
import { metadataFields, readSnapshot, sourcePosition } from '@/src/store';

const PASSAGE_ID = /^sha256:[a-f0-9]{64}$/;

/**
 * The stored passages with these IDs, in the order asked, each once: the full
 * text and its coordinates from the published snapshot. It reads only the
 * snapshot, under the index lock as search does: no source file, no vector
 * pack, no credential and no provider call. Only passage IDs, which search
 * returns, are accepted; the IDs of list items and table rows stay internal.
 * One unknown ID fails the whole call, naming the unknown IDs.
 */
export async function get(root: string, config: Config, ids: readonly string[]) {
  const wanted = [...new Set(ids)];
  if (!wanted.length || wanted.some((id) => !PASSAGE_ID.test(id)))
    throw new AppError('PASSAGE_NOT_FOUND', { reason: 'malformed_id' });
  const snapshot = await withIndexLock(root, () => readSnapshot(root, config));
  const byId = new Map(snapshot.chunks.map((chunk) => [chunk.passageId, chunk]));
  const unknown = wanted.filter((id) => !byId.has(id));
  if (unknown.length)
    throw new AppError('PASSAGE_NOT_FOUND', { reason: 'unknown_id', passageIds: unknown });
  const sources = new Map(snapshot.sources.map((source) => [source.source, source]));
  const metadata = metadataFields(snapshot);
  return {
    preparedAt: snapshot.preparedAt,
    passages: wanted.map((id) => {
      const chunk = byId.get(id)!;
      const source = sources.get(chunk.source);
      if (!source) throw new AppError('INDEX_INVALID');
      const from = sourcePosition(source, chunk.start),
        to = sourcePosition(source, chunk.end);
      return {
        passageId: chunk.passageId,
        source: chunk.source,
        ...metadata(chunk),
        heading: chunk.heading,
        headings: chunk.headings,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        span: {
          start: chunk.start,
          end: chunk.end,
          startLine: from.line,
          startColumn: from.column,
          endLine: to.line,
          endColumn: to.column,
        },
        text: chunk.text,
      };
    }),
  };
}
