# Third-party license record

Checked and accepted for the listed versions and uses on 2026-09-06. Do not reopen
this review unless a dependency, its license, or our use/distribution changes.
This is a record of the checked components, not a perpetual blanket clearance.

| Component                  | Checked version / revision                                | License                                   | Use                                                                  |
| -------------------------- | --------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------- |
| Qwen tokenizer data        | `1d8ad4ca9b3dd8059ad90a75d4983776a23d44af`                | Apache-2.0                                | Embedded vocabulary, compacted; Voyage postprocessor derived locally |
| Hugging Face JS tokenizers | 0.1.3                                                     | Apache-2.0                                | Embedded tokenizer implementation                                    |
| js-tiktoken                | 1.0.21                                                    | MIT                                       | Embedded OpenAI-compatible counting                                  |
| base64-js                  | 1.5.1                                                     | MIT                                       | js-tiktoken dependency                                               |
| Fastify documentation      | `70b14e92c0b55e8201f5530ba2e6bab4e928c784`                | MIT                                       | Evaluation corpus only                                               |
| uv documentation           | `8473ecba11664c70628d776c44f60afefee0b49f`                | MIT OR Apache-2.0                         | Evaluation corpus only                                               |
| iglo documentation         | `9670f625661e46935ec1523bb70c6dd8b35d48e4`                | No license at pin                         | User-owned local evaluation; not an externally licensed corpus       |
| Bun runtime                | 1.4.2, `744846f844374847c902b5e7fd59b4342a51ef99`         | MIT                                       | Embedded in the executable by `bun build --compile`                  |
| JavaScriptCore / WebKit    | oven-sh/WebKit `2e2aa2290fac856d6f451ceacb58f7f5b44dd057` | LGPL-2 (some files LGPL-2.1, BSD)         | Statically linked into the Bun runtime                               |
| Libraries Bun links        | Revisions pinned in Bun's `scripts/build/deps/`           | See Bun's `LICENSE.md` (tinycc: LGPL-2.1) | Statically linked into the Bun runtime                               |

Full license copies are generated artifacts, not maintained source files.
`scripts/build.sh` restores the four tokenizer component notices from immutable
repository commit `005b7a2771c7f756ea652a45cb59e7bca8cc26e7` into ignored
`dist/THIRD_PARTY_NOTICES.txt`. Keep this file with distributions of `dist/iglo.memory`;
a summary or a URL does not replace required license text. Builds need Git and
that historical commit available, including in shallow checkouts. Preserve the
commit or replace it with a pinned archive before rewriting repository history.

The Bun runtime rows were added on 2026-11-30, when the executables began to be
distributed as GitHub Releases ([releasing](releasing.md)). Every release
tarball contains this notices file. Because `bun build --compile` embeds the Bun
runtime, the build also appends a "Bun runtime" section. `scripts/third-party-notices.ts` fetches its inputs from the
oven-sh/bun commit of tag `bun-v1.4.2` and the oven-sh/WebKit commit that Bun
pins, checks each against a recorded size and SHA-256, and caches verified copies
in ignored `.cache/third-party-notices/`, so later builds work offline. The
section contains:

- Bun's `LICENSE.md` and license documentation page (MIT statement, linked
  libraries and their licenses, polyfills);
- the full texts of LGPL-2 (JavaScriptCore `COPYING.LIB`), LGPL-2.1 and WebKit's
  Apple BSD notice, and Bun's copy of Apache-2.0;
- where to get the exact WebKit, tinycc and Bun sources, and how to rebuild this
  executable with `scripts/build.sh` against a modified Bun runtime.

Bun's repository has no separate MIT text with a copyright line for Bun itself,
and does not carry the license texts of the other libraries it links (BoringSSL,
ICU, zlib-ng, zstd, c-ares, mimalloc, lol-html, simdutf, libarchive and others).
For those, the notices give the license name, the upstream URL and the pinned
revision in Bun's build configuration, not the text. That is a known gap, not a
conclusion that the texts are unnecessary. When the Bun version in
`scripts/build.sh` changes, update the pins, sizes and digests in
`scripts/third-party-notices.ts` with it; the script refuses a WebKit pin that
does not match Bun's `WEBKIT_VERSION`.

Corpus materialization already retrieves and hash-checks Fastify/uv notices from
the pinned upstream checkouts into the evaluation directory. Duplicate copies
are unnecessary here. Toolchain dependencies that are not embedded in the
executable remain governed by their own notices.

QMD is not a component: iglo.memory contains none of its code, and the
executable does not embed or run it. Its MIT copyright notice is kept as
attribution in the root [`NOTICE`](../NOTICE) file, next to the project's own
[`LICENSE`](../LICENSE) ([license decision](decisions.md#license)).

Terms: [MIT](https://opensource.org/license/mit) and
[Apache-2.0 redistribution conditions](https://www.apache.org/licenses/LICENSE-2.0#redistribution).
