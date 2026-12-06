import { describe, expect, test } from 'bun:test';
import type { Chunk } from '@/src/chunks';
import {
  buildLexical,
  fold,
  queryTerms,
  scoreLexical,
  stem,
  tokenize,
  validateLexical,
} from '@/src/lexical';

function chunk(passageId: string, text: string, source = '', headings: string[] = []): Chunk {
  return {
    passageId,
    text,
    source,
    headings,
    heading: headings.at(-1) ?? '',
    start: 0,
    end: text.length,
    startLine: 1,
    endLine: 1,
    chunkHash: passageId,
  };
}

describe('prepared BM25', () => {
  test('hand-calculated rare term, document lengths, unique queries and zero matches', () => {
    const chunks = [
      chunk('a', 'rare common common'),
      chunk('b', 'common'),
      chunk('c', 'other other'),
    ];
    const index = validateLexical(JSON.parse(JSON.stringify(buildLexical(chunks))), chunks);
    // N=3, df(rare)=1, length(a)=3, average=2, tf=1.
    const expected = (Math.log(1 + 2.5 / 1.5) * 2.2) / (1 + 1.2 * (0.25 + (0.75 * 3) / 2));
    expect(scoreLexical(index, 'rare').map((item) => item.passageId)).toEqual(['a']);
    expect(scoreLexical(index, 'rare')[0]!.score).toBeCloseTo(expected, 12);
    expect(scoreLexical(index, 'rare rare')).toEqual(scoreLexical(index, 'rare'));
    expect(scoreLexical(index, 'absent')).toEqual([]);
    expect(scoreLexical(index, 'rare')[0]!.score).toBeGreaterThan(
      scoreLexical(index, 'common').find((item) => item.passageId === 'a')!.score,
    );
  });

  test('field weights and empty fields use all passages in N', () => {
    const chunks = [
      chunk('body', 'target'),
      chunk('heading', '', '', ['target']),
      chunk('path', '', 'target'),
    ];
    const scores = scoreLexical(buildLexical(chunks), 'target');
    expect(scores.map((item) => item.passageId)).toEqual(['heading', 'path', 'body']);
    expect(scores[0]!.score).toBeCloseTo(scores[2]!.score * 2, 12);
    expect(scoreLexical(buildLexical([]), 'target')).toEqual([]);
  });

  test('identifier aliases are unique per occurrence with Unicode casing', () => {
    expect(
      tokenize('API_KEY_MISSING readSnapshot HTTPServer .agent/knowledge/auth.md E_AUTH_403'),
    ).toEqual([
      'api_key_missing',
      'api',
      'key',
      'missing',
      'readsnapshot',
      'read',
      'snapshot',
      'httpserver',
      'http',
      'server',
      'agent/knowledge/auth.md',
      'agent',
      'knowledge',
      'auth',
      'md',
      'e_auth_403',
      'e',
      'auth',
      '403',
    ]);
    expect(tokenize('foo_foo foo_foo Łódź ŻółtySerwer HTTPŻądanie')).toEqual([
      'foo_foo',
      'foo',
      'foo_foo',
      'foo',
      'łódź',
      'żółtyserwer',
      'żółty',
      'serwer',
      'httpżądanie',
      'http',
      'żądanie',
    ]);
  });

  test('hostile object keys survive serialization without prototype reads', () => {
    const chunks = [
      chunk('__proto__', 'constructor prototype toString'),
      chunk('constructor', 'other'),
    ];
    const index = validateLexical(JSON.parse(JSON.stringify(buildLexical(chunks))), chunks);
    expect(scoreLexical(index, 'constructor').map((item) => item.passageId)).toEqual(['__proto__']);
    expect(scoreLexical(index, 'valueOf')).toEqual([]);
  });

  test('prepared validation needs no source body tokenization', () => {
    const chunks = [chunk('a', 'test')];
    const index = buildLexical(chunks);
    Object.defineProperty(chunks[0], 'text', {
      get() {
        throw new Error('body read');
      },
    });
    expect(validateLexical(index, chunks)).toBe(index);
    expect(scoreLexical(index, 'test')).toHaveLength(1);
  });

  test('rejects inconsistent persisted statistics and postings', () => {
    const chunks = [chunk('a', 'rare rare'), chunk('b', 'common')];
    const mutations: ((value: ReturnType<typeof buildLexical>) => void)[] = [
      (value) => {
        value.count++;
      },
      (value) => {
        value.fields.body.totalLength++;
      },
      (value) => {
        value.fields.body.lengths.a = 1;
      },
      (value) => {
        value.fields.body.terms.rare!.df = 2;
      },
      (value) => {
        value.fields.body.terms.rare!.postings[0]![1] = 0;
      },
      (value) => {
        value.fields.body.terms.rare!.postings[0]![1] = 1.5;
      },
      (value) => {
        value.fields.body.terms.rare!.postings[0]![0] = 'unknown';
      },
      (value) => {
        value.fields.body.terms.rare!.df = 2;
        value.fields.body.terms.rare!.postings.push(['a', 2]);
      },
      (value) => {
        delete value.fields.body.lengths.b;
      },
      (value) => {
        value.fields.body.lengths.extra = 0;
      },
      (value) => {
        value.fields.body.terms.rare!.postings[0]![1] = Number.MAX_SAFE_INTEGER;
      },
    ];
    for (const mutate of mutations) {
      const value = structuredClone(buildLexical(chunks));
      mutate(value);
      expect(() => validateLexical(value, chunks)).toThrow(
        expect.objectContaining({ code: 'INDEX_INVALID' }),
      );
    }
  });
});

describe('Polish-aware query terms', () => {
  test('filler words leave the BM25 query unless nothing else is left', () => {
    expect(queryTerms('Czy mogę deployować lumo.dev?')).toEqual([
      'deployować',
      'lumo.dev',
      'lumo',
      'dev',
    ]);
    expect(queryTerms('jak się logować po ssh')).toEqual(['logować', 'ssh']);
    expect(queryTerms('how do I rotate the keys')).toEqual(['rotate', 'keys']);
    expect(queryTerms('czy jak')).toEqual(['czy', 'jak']);
    // A filler word in the notes no longer pulls in an unrelated bullet.
    const chunks = [chunk('rule', 'deploy po merge do main'), chunk('other', 'mogę zawsze pytać')];
    expect(
      scoreLexical(buildLexical(chunks), 'czy mogę deployować').map((x) => x.passageId),
    ).toEqual(['rule']);
  });

  test('names, backticked words and flags stay in the query', () => {
    // Fillers match as written: mają is filler, Maja the name is not; są is, SA is not.
    expect(queryTerms('Kiedy mają urlop Maja i Lumo SA?')).toEqual(['urlop', 'maja', 'lumo', 'sa']);
    expect(queryTerms('czy moge deployowac')).toEqual(['deployowac']);
    expect(queryTerms('czy są testy')).toEqual(['testy']);
    expect(queryTerms('does it work')).toEqual(['it', 'work']);
    expect(queryTerms('what will the may release do')).toEqual(['will', 'may', 'release']);
    expect(queryTerms('what does the `jak` flag do')).toEqual(['jak', 'flag']);
    expect(queryTerms('git push -u origin')).toEqual(['git', 'push', 'u', 'origin']);
    expect(queryTerms('git push --force-with-lease')).toEqual([
      'git',
      'push',
      'force-with-lease',
      'force',
      'with',
      'lease',
    ]);
    // A hyphen inside a word is not a flag.
    expect(queryTerms('it re-signs the traffic')).toEqual([
      'it',
      're-signs',
      're',
      'signs',
      'traffic',
    ]);
  });

  test('six-letter stems join inflected forms at half weight', () => {
    expect(stem('deployować')).toBe('deploy');
    expect(stem('deploymentu')).toBe('deploy');
    expect(stem('deploy')).toBe('deploy');
    expect(stem('paragonu')).toBe('parago');
    expect(stem('łódzkie')).toBe('lodzki');
    expect(stem('deplo')).toBeUndefined();
    expect(stem('v0.1.6')).toBeUndefined();
    expect(stem('e_auth_403')).toBeUndefined();
    const chunks = [chunk('exact', 'deploy'), chunk('inflected', 'deployować'), chunk('none', 'x')];
    const index = buildLexical(chunks);
    const scores = new Map(scoreLexical(index, 'deploy').map((x) => [x.passageId, x.score]));
    expect([...scores.keys()]).toEqual(['exact', 'inflected']);
    // Same df and length: the stem form scores half of the written word.
    expect(scores.get('inflected')!).toBeCloseTo(scores.get('exact')! / 2, 12);
    // The written word never scores twice through its own stem.
    const alone = buildLexical([chunk('a', 'common rare'), chunk('b', 'other')]);
    const common = scoreLexical(alone, 'common')[0]!.score;
    const rare = scoreLexical(alone, 'rare')[0]!.score;
    expect(common).toBeCloseTo(rare, 12);
  });

  test('trigram fallback only for a term that no word or stem finds', () => {
    const chunks = [
      chunk('compound', 'autodeploy z GitHub Actions'),
      chunk('other', 'backup co noc'),
    ];
    const index = buildLexical(chunks);
    expect(scoreLexical(index, 'deploy').map((x) => x.passageId)).toEqual(['compound']);
    expect(scoreLexical(index, 'kubernetes')).toEqual([]);
    // A term found as a word gets no fuzzy matches on top.
    const both = buildLexical([chunk('word', 'deploy'), chunk('compound', 'autodeploy')]);
    expect(scoreLexical(both, 'deploy').map((x) => x.passageId)).toEqual(['word']);
  });

  test('trigram fallback skips identifiers and keeps the best three by Dice', () => {
    const near = buildLexical([chunk('v6', 'v0.1.6 E_AUTH_403'), chunk('other', 'backup')]);
    // Only the parts found as written score; `v0.1.6` is no near match for `v0.1.9`.
    expect(scoreLexical(near, 'v0.1.9')).toEqual(scoreLexical(near, 'v0 1'));
    expect(scoreLexical(near, 'E_AUTH_404')).toEqual(scoreLexical(near, 'e auth'));
    // Against a sort of every vocabulary term by Dice of string trigram sets.
    const grams = (term: string) => {
      const padded = ` ${fold(term)} `;
      return new Set(Array.from({ length: padded.length - 2 }, (_, i) => padded.slice(i, i + 3)));
    };
    const dice = (a: Set<string>, b: Set<string>) =>
      (2 * [...a].filter((gram) => b.has(gram)).length) / (a.size + b.size);
    let seed = 7;
    const random = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 4294967296;
    };
    const letters = 'abcdełą';
    const word = () =>
      Array.from(
        { length: 3 + Math.floor(random() * 6) },
        () => letters[Math.floor(random() * letters.length)],
      ).join('');
    const vocabulary = [...new Set(Array.from({ length: 2000 }, word))];
    const index = buildLexical(vocabulary.map((term) => chunk(term, term)));
    for (let i = 0; i < 40; i++) {
      // No vocabulary word starts with z: no stem match, so every query takes the fallback.
      const query = 'z' + word() + word();
      const wanted = grams(query);
      const expected = vocabulary
        .map((term) => ({ term, value: dice(wanted, grams(term)) }))
        .filter((item) => item.value >= 0.5)
        .sort((a, b) => b.value - a.value || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0))
        .slice(0, 3);
      const got = scoreLexical(index, query);
      if (wanted.size < 4) expect(got).toEqual([]);
      else
        expect(new Set(got.map((x) => x.passageId))).toEqual(new Set(expected.map((x) => x.term)));
    }
    // Only the first four words that nothing else finds get the fallback.
    const many = buildLexical(
      ['alphax', 'bravox', 'charlx', 'deltax', 'echoxx'].map((term) => chunk(term, term)),
    );
    expect(
      scoreLexical(many, 'alphay bravoy charly deltay echoxy')
        .map((x) => x.passageId)
        .sort(),
    ).toEqual(['alphax', 'bravox', 'charlx', 'deltax']);
  });

  test('an index prepared before the change scores with stems, no rebuild', () => {
    const chunks = [chunk('a', 'Deploy Paragonu po merge'), chunk('b', 'backup co noc')];
    const stored = JSON.parse(JSON.stringify(buildLexical(chunks)));
    expect(stored.profile).toBe('identifier-bm25-v1');
    const index = validateLexical(stored, chunks);
    expect(scoreLexical(index, 'jak deployować Paragon').map((x) => x.passageId)).toEqual(['a']);
  });
});
