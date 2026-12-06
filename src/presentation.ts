import { AppError } from '@/src/errors';
import { tokenize, tokenOccurrences } from '@/src/lexical';
import { sourcePosition, type Index, type StoredChunk } from '@/src/store';

/**
 * Up to 400 characters of the passage, placed where the question's rarest terms
 * cluster. With a `focus` (an item of the passage that scored best), that window
 * is kept when it holds the whole item (or lies inside an item longer than the
 * window). Otherwise the window is placed the same way among those that do, and
 * among equally good placements the one that centres the item wins.
 */
export function excerpt(
  snapshot: Pick<Index, 'lexical' | 'sources'>,
  chunk: StoredChunk,
  originalQuery: string,
  focus?: { start: number; end: number },
) {
  const characters = Array.from(chunk.text);
  const size = Math.min(400, characters.length);
  const weights = new Map<string, number>();
  for (const term of new Set(tokenize(originalQuery))) {
    if (!Object.hasOwn(snapshot.lexical.fields.body.terms, term)) continue;
    const { df } = snapshot.lexical.fields.body.terms[term]!;
    weights.set(term, Math.log(1 + (snapshot.lexical.count - df + 0.5) / (df + 0.5)));
  }
  const occurrences = tokenOccurrences(chunk.text).filter(({ term }) => weights.has(term));
  /** The best start in [firstStart, lastStart]; ties go to the one nearest `centre`. */
  const place = (firstStart: number, lastStart: number, centre: number) => {
    // An occurrence is contained for every integer start in [end-size, start].
    // Sweep only those boundaries; repeated occurrences count once per query term.
    const events = new Map<number, { term: string; delta: number }[]>();
    const event = (position: number, term: string, delta: number) => {
      const list = events.get(position) ?? [];
      list.push({ term, delta });
      events.set(position, list);
    };
    for (const occurrence of occurrences) {
      const low = Math.max(firstStart, occurrence.end - size);
      const high = Math.min(lastStart, occurrence.start);
      if (low > high) continue;
      event(low, occurrence.term, 1);
      event(high + 1, occurrence.term, -1);
    }
    const counts = new Map<string, number>();
    let start = centre,
      best = 0;
    const positions = [...events.keys()].sort((a, b) => a - b);
    for (const [index, position] of positions.entries()) {
      if (position > lastStart) break;
      for (const { term, delta } of events.get(position)!)
        counts.set(term, (counts.get(term) ?? 0) + delta);
      // Stable summation makes equal term sets tie exactly, independent of history.
      let score = 0;
      for (const [term, weight] of weights) if ((counts.get(term) ?? 0) > 0) score += weight;
      // The score holds from this position up to the next event.
      const until = Math.min(lastStart, (positions[index + 1] ?? lastStart + 1) - 1);
      const nearest = Math.min(until, Math.max(position, centre));
      if (
        score > best ||
        (score === best && Math.abs(nearest - centre) < Math.abs(start - centre))
      ) {
        best = score;
        start = nearest;
      }
    }
    return start;
  };
  let start = place(0, characters.length - size, 0);
  if (focus) {
    const from = focus.start - chunk.start,
      to = focus.end - chunk.start;
    const long = to - from >= size;
    const shown = long ? start >= from && start + size <= to : start <= from && start + size >= to;
    if (!shown) {
      const firstStart = long ? from : Math.max(0, to - size);
      const lastStart = long ? to - size : Math.min(characters.length - size, from);
      const centre = long
        ? from
        : Math.min(lastStart, Math.max(firstStart, from - Math.floor((size - (to - from)) / 2)));
      start = place(firstStart, lastStart, centre);
    }
  }
  const end = start + size;
  const source = snapshot.sources.find((item) => item.source === chunk.source);
  if (!source) throw new AppError('INDEX_INVALID');
  const absoluteStart = chunk.start + start,
    absoluteEnd = chunk.start + end;
  const from = sourcePosition(source, absoluteStart),
    to = sourcePosition(source, absoluteEnd);
  return {
    snippet:
      (start > 0 ? '…' : '') +
      characters.slice(start, end).join('') +
      (end < characters.length ? '…' : ''),
    snippetSpan: {
      start: absoluteStart,
      end: absoluteEnd,
      startLine: from.line,
      startColumn: from.column,
      endLine: to.line,
      endColumn: to.column,
    },
  };
}
