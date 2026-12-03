import { expect, test } from 'bun:test';
import { expand, parseExpansion, summarizeExpansion } from '@/src/expansion';
import replay from '@/test/fixtures/expansion-literal-failures.json';

// Each of these responses failed a whole search with EXPANSION_FAILED before
// roadmap U8: one variant broke the protected-literal check. They now drop
// only the offending variants. f16, f31 and f47 are the recorded fresh-run
// responses; h44 is reconstructed (see the fixture's `source`). They were
// recorded from the model of that time, which the parser checks against.
const cases = new Map(replay.cases.map((item) => [item.id, item]));
const variants = (value: { lex: string[]; vec: string[]; hyde: string[] }) => [
  ...value.lex,
  ...value.vec,
  ...value.hyde,
];

test('replayed literal failures drop only the offending variants', () => {
  expect([...cases.keys()]).toEqual(['f16', 'f31', 'f47', 'h44']);
  for (const item of replay.cases) {
    const result = parseExpansion(item.body, item.query, item.body.model);
    expect(result).toEqual(item.expected);
    expect(result.dropped).toBeGreaterThan(0);
    expect(summarizeExpansion(result).status).toBe('partial');
  }
});

test('replayed survivors keep the literal protection that rejected their siblings', () => {
  const kept = (id: string) => {
    const item = cases.get(id)!;
    return variants(parseExpansion(item.body, item.query, item.body.model));
  };
  // f16: the HyDE passage invented the backticked literal `uv lock --no-sources`.
  expect(kept('f16').some((text) => text.includes('`uv lock --no-sources`'))).toBe(false);
  for (const text of kept('f16')) expect(text).toContain('--no-sources');
  // f31: four variants rewrote HTTP2 as HTTP/2; only the faithful one remains.
  expect(kept('f31')).toEqual(['web browsers Fastify HTTP2 server without TLS']);
  // f47 and h44: a keyword variant dropped the protected name or digest.
  for (const text of kept('f47')) expect(text).toContain('HeroDevs');
  for (const text of kept('h44')) expect(text).toContain('SHA-256');
});

test('replayed responses pass through expand with the same outcome', async () => {
  for (const item of replay.cases) {
    const request: typeof fetch = Object.assign(async () => Response.json(item.body), {
      preconnect: fetch.preconnect,
    });
    expect(
      await expand(
        item.query,
        'fixture',
        { deadline: performance.now() + 30000 },
        request,
        item.body.model,
      ),
    ).toEqual(item.expected);
  }
});
