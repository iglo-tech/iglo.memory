import { compareUtf8, type Chunk, type Item } from '@/src/chunks';
import { AppError } from '@/src/errors';
import { record as isRecord } from '@/src/files';

export const LEXICAL_PROFILE = 'identifier-bm25-v1';
type Term = { df: number; postings: [string, number][] };
type Field = { totalLength: number; lengths: Record<string, number>; terms: Record<string, Term> };
export type LexicalIndex = {
  profile: typeof LEXICAL_PROFILE;
  count: number;
  fields: { body: Field; headings: Field; path: Field };
};
const weights = { body: 1, headings: 2, path: 2 } as const;
const fieldNames = ['body', 'headings', 'path'] as const;
const map = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** Unicode property escapes and default Unicode lowercasing; no locale or stemming. */
export function tokenize(text: string): string[] {
  const result: string[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}](?:[\p{L}\p{N}_./:@-]*[\p{L}\p{N}])?/gu)) {
    const token = match[0];
    const aliases = new Set([token.toLowerCase()]);
    for (const part of token.split(/[_./:@-]+/u)) {
      aliases.add(part.toLowerCase());
      for (const component of part
        .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
        .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
        .split(' '))
        aliases.add(component.toLowerCase());
    }
    result.push(...aliases);
  }
  return result;
}

export type TokenOccurrence = { term: string; start: number; end: number };

/** Codepoint ranges of complete tokens and their identifier aliases. */
export function tokenOccurrences(text: string): TokenOccurrence[] {
  const offsets = new Map<number, number>();
  let units = 0,
    points = 0;
  offsets.set(0, 0);
  for (const character of text) {
    units += character.length;
    offsets.set(units, ++points);
  }
  const result: TokenOccurrence[] = [];
  const add = (term: string, start: number) => {
    result.push({
      term: term.toLowerCase(),
      start: offsets.get(start)!,
      end: offsets.get(start + term.length)!,
    });
  };
  for (const match of text.matchAll(/[\p{L}\p{N}](?:[\p{L}\p{N}_./:@-]*[\p{L}\p{N}])?/gu)) {
    add(match[0], match.index);
    for (const part of match[0].matchAll(/[^_./:@-]+/gu)) {
      const start = match.index + part.index;
      add(part[0], start);
      let offset = start;
      for (const component of part[0]
        .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
        .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
        .split(' ')) {
        add(component, offset);
        offset += component.length;
      }
    }
  }
  return result;
}

export function buildLexical(chunks: Chunk[]): LexicalIndex {
  const fields = {} as LexicalIndex['fields'];
  const ids = new Set(chunks.map((chunk) => chunk.passageId));
  if (ids.size !== chunks.length) throw new AppError('INDEX_INVALID');
  for (const name of fieldNames) {
    const field: Field = { totalLength: 0, lengths: map(), terms: map() };
    for (const chunk of chunks) {
      const text =
        name === 'body' ? chunk.text : name === 'path' ? chunk.source : chunk.headings.join('\n');
      const tokens = tokenize(text);
      field.lengths[chunk.passageId] = tokens.length;
      field.totalLength += tokens.length;
      const frequencies = new Map<string, number>();
      for (const token of tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
      for (const [token, frequency] of frequencies) {
        const term = own(field.terms, token) ?? { df: 0, postings: [] };
        term.df++;
        term.postings.push([chunk.passageId, frequency]);
        field.terms[token] = term;
      }
    }
    fields[name] = field;
  }
  return { profile: LEXICAL_PROFILE, count: chunks.length, fields };
}

/** Items are scored with their lead (table header, enclosing items) as body text. */
export function itemLexicalView(item: Item): Chunk {
  return { ...item, text: item.lead + item.text };
}

function invalid(): never {
  throw new AppError('INDEX_INVALID');
}
function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : invalid();
}
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return invalid();
  return value;
}
function keys(value: Record<string, unknown>, expected: readonly string[]) {
  if (
    Object.keys(value).length !== expected.length ||
    expected.some((key) => !Object.hasOwn(value, key))
  )
    invalid();
}

/** Validate persisted statistics, never reconstruct them by tokenizing source bodies. */
export function validateLexical(value: unknown, chunks: Chunk[]): LexicalIndex {
  const index = record(value);
  keys(index, ['profile', 'count', 'fields']);
  if (index.profile !== LEXICAL_PROFILE || integer(index.count) !== chunks.length) invalid();
  const ids = new Set(chunks.map((chunk) => chunk.passageId));
  if (ids.size !== chunks.length) invalid();
  const fields = record(index.fields);
  keys(fields, fieldNames);
  for (const name of fieldNames) {
    const field = record(fields[name]);
    keys(field, ['totalLength', 'lengths', 'terms']);
    const lengths = record(field.lengths);
    keys(lengths, [...ids]);
    let total = 0;
    for (const id of ids) total += integer(lengths[id]);
    if (!Number.isSafeInteger(total) || integer(field.totalLength) !== total) invalid();
    const sums = new Map<string, number>();
    for (const [token, rawTerm] of Object.entries(record(field.terms))) {
      if (!token || token.toLowerCase() !== token) invalid();
      const term = record(rawTerm);
      keys(term, ['df', 'postings']);
      const df = integer(term.df);
      if (!df || df > ids.size || !Array.isArray(term.postings) || term.postings.length !== df)
        invalid();
      const seen = new Set<string>();
      for (const posting of term.postings as unknown[]) {
        if (!Array.isArray(posting) || posting.length !== 2) invalid();
        const [id, rawFrequency] = posting as unknown[];
        const frequency = integer(rawFrequency);
        if (typeof id !== 'string' || !ids.has(id) || seen.has(id) || !frequency) invalid();
        seen.add(id);
        const sum = (sums.get(id) ?? 0) + frequency;
        if (!Number.isSafeInteger(sum)) invalid();
        sums.set(id, sum);
      }
    }
    for (const id of ids) if ((sums.get(id) ?? 0) !== lengths[id]) invalid();
  }
  return value as LexicalIndex;
}

/**
 * The stored form of a lexical index (snapshot schema 4): a unit is its
 * position in the snapshot's passage or item list, not its 71-character
 * passage ID. Per field, `lengths` lists each unit's token count in order and
 * each term maps to flat `[unit, frequency, unit, frequency, …]` pairs in unit
 * order. Postings were 87% of a schema-3 snapshot of 29,000 units.
 */
type StoredField = { totalLength: number; lengths: number[]; terms: Record<string, number[]> };
export type StoredLexical = {
  profile: typeof LEXICAL_PROFILE;
  count: number;
  fields: { body: StoredField; headings: StoredField; path: StoredField };
};

/** The stored form of `index`, built over `units` (by buildLexical, in this order). */
export function encodeLexical(index: LexicalIndex, units: readonly Chunk[]): StoredLexical {
  const position = new Map(units.map((unit, at) => [unit.passageId, at]));
  const fields = {} as StoredLexical['fields'];
  for (const name of fieldNames) {
    const field = index.fields[name];
    const terms = map<number[]>();
    for (const [token, term] of Object.entries(field.terms))
      terms[token] = term.postings.flatMap(([id, frequency]) => [position.get(id)!, frequency]);
    fields[name] = {
      totalLength: field.totalLength,
      lengths: units.map((unit) => field.lengths[unit.passageId]!),
      terms,
    };
  }
  return { profile: index.profile, count: index.count, fields };
}

/**
 * Validates a stored index against `units` and returns the in-memory form,
 * equal to what buildLexical made: the same keys in the same order, and
 * postings in unit order. Checks what validateLexical checks: every count a
 * non-negative integer, each unit at most once per term, positive
 * frequencies, and each unit's frequencies summing to its length.
 */
export function decodeLexical(value: unknown, units: readonly Chunk[]): LexicalIndex {
  const index = record(value);
  keys(index, ['profile', 'count', 'fields']);
  if (index.profile !== LEXICAL_PROFILE || integer(index.count) !== units.length) invalid();
  const ids = units.map((unit) => unit.passageId);
  if (new Set(ids).size !== ids.length) invalid();
  const stored = record(index.fields);
  keys(stored, fieldNames);
  const fields = {} as LexicalIndex['fields'];
  for (const name of fieldNames) {
    const field = record(stored[name]);
    keys(field, ['totalLength', 'lengths', 'terms']);
    if (!Array.isArray(field.lengths) || field.lengths.length !== ids.length) invalid();
    const lengths = map<number>();
    let total = 0;
    for (let at = 0; at < ids.length; at++) total += lengths[ids[at]!] = integer(field.lengths[at]);
    if (!Number.isSafeInteger(total) || integer(field.totalLength) !== total) invalid();
    const sums = new Float64Array(ids.length);
    const terms = map<Term>();
    for (const [token, pairs] of Object.entries(record(field.terms))) {
      if (!token || token.toLowerCase() !== token) invalid();
      if (
        !Array.isArray(pairs) ||
        !pairs.length ||
        pairs.length % 2 ||
        pairs.length > 2 * ids.length
      )
        invalid();
      const postings: [string, number][] = [];
      let previous = -1;
      for (let at = 0; at < pairs.length; at += 2) {
        const unit = pairs[at],
          frequency = pairs[at + 1];
        if (
          typeof unit !== 'number' ||
          !Number.isSafeInteger(unit) ||
          unit <= previous ||
          unit >= ids.length ||
          typeof frequency !== 'number' ||
          !Number.isSafeInteger(frequency) ||
          frequency < 1
        )
          invalid();
        previous = unit;
        sums[unit] = sums[unit]! + frequency;
        postings.push([ids[unit]!, frequency]);
      }
      terms[token] = { df: postings.length, postings };
    }
    for (let at = 0; at < ids.length; at++) if (sums[at] !== lengths[ids[at]!]) invalid();
    fields[name] = { totalLength: total, lengths, terms };
  }
  return { profile: LEXICAL_PROFILE, count: ids.length, fields };
}

/**
 * Words that frame a question instead of naming its topic: "czy mogę", "jak
 * się", "how do I", "what is the". A small, terse corpus gives them a high
 * IDF, so a bullet that happens to contain "mi" or "po" would outrank the one
 * about the asked topic. They are dropped from the lexical query only, never
 * from the index or the reranked question. Matched as written, plus the
 * Polish words typed without diacritics, except where that spelling is also a
 * name: `maja` (mają) is Maja, `sa` (są) is SA. English words that are also
 * names or terms (`it`, `may`, `will`, `us`) are not listed.
 */
const POLISH_FILLER = [
  'czy jak jaki jaka jakie jakiego jakich jakim kto kogo komu co czego czym gdzie kiedy który która które którego których czemu dlaczego ile',
  'mogę można możemy możesz może wolno trzeba należy muszę musimy musi powinienem powinnam powinniśmy powinien powinna powinno mam mamy ma mają jest są był była było być',
  'się mi mnie nam nas ja my ty on ona ono oni to ten ta te tego tej tym jego jej ich mój moja moje nasz nasza nasze swój swoja swoje',
  'w we z ze że na do od po o u za przy dla bez pod nad przez i a oraz albo lub ale czyli też już jeszcze teraz sam sama sami samemu tylko jako tak nie',
  'zrobić robić robi',
]
  .join(' ')
  .split(' ');
const ENGLISH_FILLER = [
  'how what which who whom whose where when why can could might must should shall would do does did done am is are was were be been being have has had',
  'i me my we our you your its they them their this that these those the a an of to in on at by for with from about into and or but not',
]
  .join(' ')
  .split(' ');
const FILLER = new Set([
  ...POLISH_FILLER,
  ...POLISH_FILLER.map((word) => fold(word)).filter((word) => word !== 'maja' && word !== 'sa'),
  ...ENGLISH_FILLER,
]);
/** Prefix length of the stem leg: Polish inflects at the end of a word. */
const STEM_LENGTH = 6;
/** Stem and trigram matches count less than the word as written. */
const STEM_WEIGHT = 0.5;
const TRIGRAM_WEIGHT = 0.3;
const TRIGRAM_MINIMUM = 0.5;
const TRIGRAM_TERMS = 3;
/** Query words that get the trigram fallback, the first in query order. */
const TRIGRAM_QUERY_TERMS = 4;

/** Lowercase term without diacritics; ł has no decomposition, so it is mapped. */
export function fold(term: string): string {
  return term.normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/gu, 'l');
}
/**
 * The first six letters of a word of at least six letters: `deployować`,
 * `deployuje`, `deploymentu` and `deploy` all become `deploy`. Not a Polish
 * stemmer, which would need a dictionary: a prefix also joins some unrelated
 * words, so a stem match weighs half as much as the written word.
 */
export function stem(term: string): string | undefined {
  const letters = Array.from(fold(term));
  if (letters.length < STEM_LENGTH || !/^\p{L}+$/u.test(letters.join(''))) return undefined;
  return letters.slice(0, STEM_LENGTH).join('');
}
/**
 * Distinct query terms for BM25: filler words removed, unless nothing else is
 * left. Words in backticks and command-line flags (`-u`, `--force`) are kept:
 * the question names them on purpose.
 */
export function queryTerms(query: string): string[] {
  const all = [...new Set(tokenize(query))];
  const named = new Set(
    [...query.matchAll(/`([^`]+)`|(?<![\p{L}\p{N}_-])--?([\p{L}\p{N}][\p{L}\p{N}_-]*)/gu)].flatMap(
      (match) => tokenize(match[1] ?? match[2]!),
    ),
  );
  const content = all.filter((term) => named.has(term) || !FILLER.has(term));
  return content.length ? content : all;
}
/**
 * `fold` of one UTF-16 code unit, cached. Canonical decomposition works per
 * character, so folding a term unit by unit gives `fold(term)`, without a
 * string per vocabulary term. A surrogate is left to `fold` of the whole term.
 */
const unitFolds: (string | undefined)[] = [];
function foldUnit(unit: number): string {
  return (unitFolds[unit] ??= fold(String.fromCharCode(unit)));
}
/** Folded code units of a term, in a buffer reused between calls; returns their count. */
let folded = new Uint16Array(64);
function foldUnits(term: string): number {
  // A Hangul syllable decomposes into three units, the most any one unit becomes.
  if (folded.length < term.length * 3) folded = new Uint16Array(term.length * 3);
  let length = 0;
  for (let i = 0; i < term.length; i++) {
    const unit = term.charCodeAt(i);
    if (unit < 128) folded[length++] = unit;
    else {
      const value = unit >= 0xd800 && unit <= 0xdfff ? undefined : foldUnit(unit);
      if (value === undefined || length + value.length > folded.length) {
        const whole = fold(term);
        if (folded.length < whole.length) folded = new Uint16Array(whole.length);
        for (let j = 0; j < whole.length; j++) folded[j] = whole.charCodeAt(j);
        return whole.length;
      }
      for (let j = 0; j < value.length; j++) folded[length++] = value.charCodeAt(j);
    }
  }
  return length;
}
/** Code unit `at` of the term padded with a space on each side, without building it. */
const unitAt = (units: Uint16Array, length: number, at: number) =>
  at === 0 || at > length ? 32 : units[at - 1]!;
/** Trigram `at` of ` term `, three UTF-16 code units packed into one number (48 bits). */
const gramAt = (units: Uint16Array, length: number, at: number) =>
  unitAt(units, length, at) * 4294967296 +
  unitAt(units, length, at + 1) * 65536 +
  unitAt(units, length, at + 2);
/** A 16-bit hash of a trigram's units, for a bitmap that rules most trigrams out before a lookup. */
const hashOf = (first: number, second: number, third: number) =>
  (first * 961 + second * 31 + third) & 0xffff;
/** Trigrams of ` term `, folded: as many as the term has code units. */
function trigrams(term: string): Set<number> {
  const units = Uint16Array.from(fold(term), (character) => character.charCodeAt(0));
  const result = new Set<number>();
  for (let at = 0; at < units.length; at++) result.add(gramAt(units, units.length, at));
  return result;
}
type Near = { term: string; value: number };
/** Keeps the best `TRIGRAM_TERMS` by similarity, then by term, as one sort of all of them would. */
function keepBest(best: Near[], item: Near) {
  const before = (a: Near, b: Near) =>
    a.value > b.value || (a.value === b.value && compareUtf8(a.term, b.term) < 0);
  if (best.length === TRIGRAM_TERMS && !before(item, best[best.length - 1]!)) return;
  let at = best.length;
  while (at > 0 && before(item, best[at - 1]!)) at--;
  best.splice(at, 0, item);
  if (best.length > TRIGRAM_TERMS) best.pop();
}
/**
 * Vocabulary terms that share at least `TRIGRAM_MINIMUM` of each word's
 * character trigrams (Dice), the best `TRIGRAM_TERMS` per word. One pass over
 * the vocabulary for all words, with no per-term allocation and no cache: a
 * term counts its trigrams that some word holds (a bitmap rules most out), and
 * only a term that could still reach the minimum (shared at least a third of
 * the word's trigrams) counts all of its own.
 */
function nearTerms(vocabulary: readonly string[], words: string[]): Near[][] {
  const wanted = words.map(trigrams);
  const holders = new Map<number, number[]>();
  const bitmap = new Uint8Array(65536);
  wanted.forEach((grams, word) => {
    for (const gram of grams) {
      const list = holders.get(gram);
      if (list) list.push(word);
      else holders.set(gram, [word]);
      bitmap[
        hashOf(Math.floor(gram / 4294967296), Math.floor(gram / 65536) % 65536, gram % 65536)
      ] = 1;
    }
  });
  // Dice >= 0.5 needs a third of the word's trigrams shared, and a term of n
  // folded units has n trigrams: a term stops once the rest cannot get there.
  const needed = Math.ceil(Math.min(...wanted.map((grams) => grams.size)) / 3);
  const best: Near[][] = words.map(() => []);
  const shared = new Int32Array(words.length);
  const counted: number[] = [];
  const distinct: number[] = [];
  for (const term of vocabulary) {
    const length = foldUnits(term);
    if (length < needed) continue;
    counted.length = 0;
    for (let at = 0; at < length && counted.length + length - at >= needed; at++) {
      const hash = hashOf(
        unitAt(folded, length, at),
        unitAt(folded, length, at + 1),
        unitAt(folded, length, at + 2),
      );
      if (!bitmap[hash]) continue;
      const gram = gramAt(folded, length, at);
      const list = holders.get(gram);
      if (!list || counted.includes(gram)) continue;
      if (!counted.length) shared.fill(0);
      counted.push(gram);
      for (const word of list) shared[word]!++;
    }
    if (!counted.length) continue;
    let size = 0;
    for (let word = 0; word < words.length; word++) {
      const a = wanted[word]!.size;
      if (3 * shared[word]! < a) continue;
      if (!size) {
        distinct.length = 0;
        for (let at = 0; at < length; at++) {
          const gram = gramAt(folded, length, at);
          if (!distinct.includes(gram)) distinct.push(gram);
        }
        size = distinct.length;
      }
      const value = (2 * shared[word]!) / (a + size);
      if (value >= TRIGRAM_MINIMUM) keepBest(best[word]!, { term, value });
    }
  }
  return best;
}

/**
 * Vocabulary terms per stem among `stems`, from the persisted postings, so an
 * existing index needs no rebuild. One pass over the vocabulary; a term whose
 * first letter or first six folded units start no wanted stem is skipped
 * before `stem` runs.
 */
function stemGroups(
  vocabulary: readonly string[],
  stems: ReadonlySet<string>,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  const firsts = new Set([...stems].map((key) => key[0]!));
  for (const term of vocabulary) {
    if (term.length < STEM_LENGTH || !firsts.has(foldUnit(term.charCodeAt(0)))) continue;
    // The first six folded units are the stem unless one is a surrogate; only a hit pays for `stem`.
    if (foldUnits(term) < STEM_LENGTH) continue;
    const prefix = String.fromCharCode(...folded.subarray(0, STEM_LENGTH));
    if (!stems.has(prefix) && !/[\uD800-\uDFFF]/u.test(prefix)) continue;
    const key = stem(term);
    if (!key || !stems.has(key)) continue;
    const group = groups.get(key);
    if (group) group.push(term);
    else groups.set(key, [term]);
  }
  return groups;
}
/**
 * BM25 over the body, heading and path fields with three legs per query term:
 * the word as written; its six-letter stem, which joins the vocabulary terms
 * that share it; and, only for a term that neither finds in any field,
 * vocabulary terms that share most of its character trigrams (`autodeploy`
 * for `deploy`).
 */
export function scoreLexical(
  index: LexicalIndex,
  query: string,
): { passageId: string; score: number }[] {
  const scores = new Map<string, number>();
  const terms = queryTerms(query);
  if (!index.count) return [];
  const add = (
    name: (typeof fieldNames)[number],
    postings: ReadonlyMap<string, number>,
    weight: number,
  ) => {
    const field = index.fields[name];
    const average = field.totalLength / index.count;
    const idf = Math.log(1 + (index.count - postings.size + 0.5) / (postings.size + 0.5));
    for (const [id, frequency] of postings) {
      const length = own(field.lengths, id)!;
      const score =
        weight *
        weights[name] *
        idf *
        ((frequency * 2.2) / (frequency + 1.2 * (0.25 + (0.75 * length) / average)));
      scores.set(id, (scores.get(id) ?? 0) + score);
    }
  };
  const unmatched = new Set(terms);
  const stems = new Set(terms.map(stem).filter((key) => key !== undefined));
  // One listing of each field's vocabulary serves the stem and the trigram scans.
  const vocabularies = new Map<string, string[]>();
  const vocabulary = (name: (typeof fieldNames)[number]) => {
    let value = vocabularies.get(name);
    if (!value) vocabularies.set(name, (value = Object.keys(index.fields[name].terms)));
    return value;
  };
  for (const name of fieldNames) {
    const field = index.fields[name];
    if (!field.totalLength) continue;
    const groups = stems.size ? stemGroups(vocabulary(name), stems) : new Map<string, string[]>();
    for (const token of terms) {
      const term = own(field.terms, token);
      if (term) {
        add(name, new Map(term.postings), 1);
        unmatched.delete(token);
      }
      // Other forms only: the word as written already scored above.
      const key = stem(token);
      const forms = ((key && groups.get(key)) || []).filter((member) => member !== token);
      if (forms.length) {
        const postings = new Map<string, number>();
        for (const member of forms)
          for (const [id, frequency] of own(field.terms, member)!.postings)
            postings.set(id, (postings.get(id) ?? 0) + frequency);
        add(name, postings, STEM_WEIGHT);
        unmatched.delete(token);
      }
    }
  }
  // Identifiers (digits, `_`, `.`) only match as written: `v0.1.9` is not `v0.1.6`. A
  // hyphen alone is left alone: `version-control` is prose.
  const fallback = [...unmatched]
    .filter((token) => !/[\d_.]/u.test(token) && trigrams(token).size >= 4)
    .slice(0, TRIGRAM_QUERY_TERMS);
  if (fallback.length) {
    const near = fieldNames.map((name) =>
      index.fields[name].totalLength ? nearTerms(vocabulary(name), fallback) : undefined,
    );
    fallback.forEach((_, word) =>
      fieldNames.forEach((name, at) => {
        for (const { term, value } of near[at]?.[word] ?? [])
          add(name, new Map(own(index.fields[name].terms, term)!.postings), TRIGRAM_WEIGHT * value);
      }),
    );
  }
  return [...scores]
    .map(([passageId, score]) => ({ passageId, score }))
    .sort((a, b) => b.score - a.score || compareUtf8(a.passageId, b.passageId));
}
