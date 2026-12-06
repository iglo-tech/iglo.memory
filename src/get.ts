import { AppError } from '@/src/errors';
import { sourcesOf, type Config } from '@/src/config';
import { scanSources } from '@/src/chunks';
import { metadataFields, RESPONSE_VERSION, sourcePosition } from '@/src/store';

const PASSAGE_ID = /^sha256:[a-f0-9]{64}$/;

/**
 * The passages with these IDs, in the order asked, each once: the full text
 * and its coordinates, from the notes as they are now. It scans and chunks the
 * notes as search does, and reads no vector, no credential and makes no
 * provider call. An ID is a hash of the passage's path, span and text, so a
 * passage that was edited or deleted since search returned it is not found.
 * Only passage IDs, which search returns, are accepted; the IDs of list items
 * and table rows stay internal. One unknown ID fails the whole call, naming
 * the unknown IDs.
 */
export function get(root: string, config: Config, ids: readonly string[]) {
  const wanted = [...new Set(ids)];
  if (!wanted.length || wanted.some((id) => !PASSAGE_ID.test(id)))
    throw new AppError('PASSAGE_NOT_FOUND', { reason: 'malformed_id' });
  const snapshot = scanSources(
    root,
    config.project,
    config.embedding.model,
    undefined,
    sourcesOf(config),
  );
  const byId = new Map(snapshot.chunks.map((chunk) => [chunk.passageId, chunk]));
  const unknown = wanted.filter((id) => !byId.has(id));
  if (unknown.length)
    throw new AppError('PASSAGE_NOT_FOUND', { reason: 'unknown_id', passageIds: unknown });
  const sources = new Map(snapshot.sources.map((source) => [source.source, source]));
  const metadata = metadataFields(snapshot);
  return {
    responseVersion: RESPONSE_VERSION,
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
