import { compareUtf8, type Chunk } from '@/src/chunks';
import { AppError } from '@/src/errors';
import { record as isRecord } from '@/src/files';

const LEXICAL_PROFILE = 'identifier-bm25-v1';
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
 * Words that frame a question instead of naming its topic: "czy mogę", "jak
 * się", "how do I", "what is the". Folded (no diacritics, ł as l). A small,
 * terse corpus gives them a high IDF, so a bullet that happens to contain "mi"
 * or "po" would outrank the one about the asked topic. They are dropped from
 * the lexical query only, never from the index or the reranked question.
 */
const FILLER = new Set(
  [
    // Polish: question words, modals, pronouns, particles, prepositions.
    'czy jak jaki jaka jakie jakiego jakich jakim kto kogo komu co czego czym gdzie kiedy ktory ktora ktore ktorego ktorych czemu dlaczego ile',
    'moge mozna mozemy mozesz moze wolno trzeba nalezy musze musimy musi powinienem powinnam powinnismy powinien powinna powinno mam mamy ma maja jest sa byl byla bylo byc',
    'sie mi mnie nam nas ja my ty on ona ono oni to ten ta te tego tej tym jego jej ich moj moja moje nasz nasza nasze swoj swoja swoje',
    'w we z ze na do od po o u za przy dla bez pod nad przez i a oraz albo lub ale czyli tez juz jeszcze teraz sam sama sami samemu tylko jako tak nie',
    'zrobic robic robi',
    // English.
    'how what which who whom whose where when why can could may might must should shall would will do does did done am is are was were be been being have has had',
    'i me my we us our you your it its they them their this that these those the a an of to in on at by for with from about into and or but not',
  ]
    .join(' ')
    .split(' '),
);
/** Prefix length of the stem leg: Polish inflects at the end of a word. */
const STEM_LENGTH = 6;
/** Stem and trigram matches count less than the word as written. */
const STEM_WEIGHT = 0.5;
const TRIGRAM_WEIGHT = 0.3;
const TRIGRAM_MINIMUM = 0.5;
const TRIGRAM_TERMS = 3;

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
/** Distinct query terms for BM25: filler words removed, unless nothing else is left. */
export function queryTerms(query: string): string[] {
  const all = [...new Set(tokenize(query))];
  const content = all.filter((term) => !FILLER.has(fold(term)));
  return content.length ? content : all;
}
/** Trigrams of UTF-16 code units: folded terms are mostly ASCII, and both sides split alike. */
function trigrams(term: string): Set<string> {
  const padded = ` ${term} `;
  const result = new Set<string>();
  for (let i = 0; i + 3 <= padded.length; i++) result.add(padded.slice(i, i + 3));
  return result;
}
/** Dice coefficient of two trigram sets. */
function similarity(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared++;
  return (2 * shared) / (a.size + b.size);
}

/**
 * Vocabulary terms per stem among `stems`, from the persisted postings, so an
 * existing index needs no rebuild. One pass over the vocabulary; a term whose
 * first letter starts no wanted stem is skipped before it is folded.
 */
function stemGroups(field: Field, stems: ReadonlySet<string>): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  if (!stems.size) return groups;
  const firsts = new Set([...stems].map((key) => key[0]!));
  for (const term of Object.keys(field.terms)) {
    if (term.length < STEM_LENGTH || !firsts.has(fold(term[0]!))) continue;
    const key = stem(term);
    if (!key || !stems.has(key)) continue;
    const group = groups.get(key);
    if (group) group.push(term);
    else groups.set(key, [term]);
  }
  return groups;
}
/** Trigrams of a field's vocabulary, built on first use: only a term nothing else finds needs them. */
const fieldTrigrams = new WeakMap<Field, { term: string; grams: Set<string> }[]>();
function vocabularyTrigrams(field: Field) {
  let value = fieldTrigrams.get(field);
  if (!value) {
    value = Object.keys(field.terms).map((term) => ({ term, grams: trigrams(fold(term)) }));
    fieldTrigrams.set(field, value);
  }
  return value;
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
  for (const name of fieldNames) {
    const field = index.fields[name];
    if (!field.totalLength) continue;
    const groups = stemGroups(field, stems);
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
  for (const token of unmatched) {
    const grams = trigrams(fold(token));
    if (grams.size < 4) continue;
    for (const name of fieldNames) {
      const field = index.fields[name];
      if (!field.totalLength) continue;
      const near = vocabularyTrigrams(field)
        .map((item) => ({ term: item.term, value: similarity(grams, item.grams) }))
        .filter((item) => item.value >= TRIGRAM_MINIMUM)
        .sort((a, b) => b.value - a.value || compareUtf8(a.term, b.term))
        .slice(0, TRIGRAM_TERMS);
      for (const { term, value } of near)
        add(name, new Map(own(field.terms, term)!.postings), TRIGRAM_WEIGHT * value);
    }
  }
  return [...scores]
    .map(([passageId, score]) => ({ passageId, score }))
    .sort((a, b) => b.score - a.score || compareUtf8(a.passageId, b.passageId));
}
