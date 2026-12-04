// Controlled provider responses for scripts/benchmark-cli.ts. Installs the
// stub when evaluated, so it must be imported before the CLI.
const dimensions = Number(process.env.IGLO_BENCH_DIMENSIONS);
const vector = Array.from({ length: dimensions }, (_, i) => Math.fround(((i % 11) - 5) / 6));
// Optional provider latency, to show what overlaps with it.
const delay = (name: string) => Bun.sleep(Number(process.env[name] ?? 0));
globalThis.fetch = Object.assign(
  async (url: string | URL | Request, init?: RequestInit) => {
    await delay(
      String(url).endsWith('/rerank')
        ? 'IGLO_BENCH_RERANK_MS'
        : String(url).endsWith('/embeddings')
          ? 'IGLO_BENCH_EMBEDDING_MS'
          : 'IGLO_BENCH_CHAT_MS',
    );
    return String(url).endsWith('/rerank')
      ? Response.json({
          model: 'rerank-2.5',
          results: JSON.parse(String(init?.body)).documents.map((text: string, index: number) => ({
            index,
            relevance_score: 1,
            document: { text },
          })),
        })
      : String(url).endsWith('/chat/completions')
        ? Response.json({
            model: JSON.parse(String(init?.body)).model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: JSON.stringify({ lex: [], vec: [], hyde: [] }),
                },
              },
            ],
          })
        : Response.json({ data: [{ index: 0, embedding: vector }] });
  },
  { preconnect: () => {} },
);
export {};
