# Third-party license record

Checked and accepted for the listed versions and uses on 2026-09-06. Do not reopen
this review unless a dependency, its license, or our use/distribution changes.
This is a record of the checked components, not a perpetual blanket clearance.

| Component                  | Checked version / revision                                 | License                           | Use                                                                  |
| -------------------------- | ---------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------- |
| Qwen tokenizer data        | `1d8ad4ca9b3dd8059ad90a75d4983776a23d44af`                 | Apache-2.0                        | Embedded vocabulary, compacted; Voyage postprocessor derived locally |
| Hugging Face JS tokenizers | 0.1.3                                                      | Apache-2.0                        | Embedded tokenizer implementation                                    |
| js-tiktoken                | 1.0.21                                                     | MIT                               | Embedded OpenAI-compatible counting                                  |
| base64-js                  | 1.5.1                                                      | MIT                               | js-tiktoken dependency                                               |
| Fastify documentation      | `70b14e92c0b55e8201f5530ba2e6bab4e928c784`                 | MIT                               | Evaluation corpus only                                               |
| uv documentation           | `8473ecba11664c70628d776c44f60afefee0b49f`                 | MIT OR Apache-2.0                 | Evaluation corpus only                                               |
| iglo documentation         | `9670f625661e46935ec1523bb70c6dd8b35d48e4`                 | No license at pin                 | User-owned local evaluation; not an externally licensed corpus       |
| Bun runtime                | 1.5.0-canary.1, `835db4a3fcb81f76d89aacc6e519953a22c5e296` | MIT                               | Embedded in the executable by `bun build --compile --aot`            |
| JavaScriptCore / WebKit    | oven-sh/WebKit `6b9bb889bd65b790a1c2b4ca0bad8f9f58797d92`  | LGPL-2 (some files LGPL-2.1, BSD) | Statically linked into the Bun runtime                               |
| TinyCC                     | oven-sh/tinycc `05f0fafaa3be31e31d7b4b5c17dc60f62c991171`  | LGPL-2.1-or-later                 | Statically linked into the Bun runtime                               |
| Other libraries Bun links  | `scripts/bun-runtime-licenses.json`                        | Per entry                         | Statically linked into the Bun runtime                               |

Full license copies are generated artifacts, not maintained source files.
`scripts/build.sh` restores the four tokenizer component notices from immutable
repository commit `005b7a2771c7f756ea652a45cb59e7bca8cc26e7` into ignored
`dist/THIRD_PARTY_NOTICES.txt`. Keep this file with distributions of `dist/iglo.memory`;
a summary or a URL does not replace required license text. Builds need Git and
that historical commit available, including in shallow checkouts. Preserve the
commit or replace it with a pinned archive before rewriting repository history.

The Bun runtime rows were added on 2026-11-30, when the executables began to be
distributed as GitHub Releases ([releasing](releasing.md)). The linked-library
texts, the source offer and the license files in each tarball were added on
2026-12-03.

## What each release ships

Every release tarball contains the executable, `LICENSE` (MIT), `NOTICE` (QMD
attribution) and `THIRD_PARTY_NOTICES.txt`. `THIRD_PARTY_NOTICES.txt` is also
a release asset of its own, listed in `SHA256SUMS`, so the release page links
it. `scripts/package.sh` refuses to package without `LICENSE` and `NOTICE`,
and the release workflow fails without them. `package.sh` also refuses an
executable whose embedded Bun (`BUN_BE_BUN=1 dist/iglo.memory --version`)
differs from the Bun version the notices describe. The installer copies all
three files to `${XDG_DATA_HOME:-~/.local/share}/iglo.memory/`, and removes
`LICENSE` and `NOTICE` there when it installs a release without them (v0.1.0).

## Bun runtime section

`bun build --compile --aot` embeds the Bun runtime, so the build appends a "Bun
runtime" section to the notices. `scripts/third-party-notices.ts` fetches each
input from a pinned source, checks it against a recorded size and SHA-256, and
caches verified copies in ignored `.cache/third-party-notices/`. Later builds
work offline. A fresh build downloads about 10 MB; network errors, 429 and 5xx
responses are retried twice with back-off. CI keeps the cache with
`actions/cache`; every cached file is re-hashed before use. A fetched file that
is only a path (a Git symlink served as its target) is rejected. The section
contains:

1. Bun's `LICENSE.md` and license documentation page, from the oven-sh/bun
   commit recorded by `npm view bun@1.4.5-canary.20261215.1 gitHead`.
2. The LGPL source offer and relinking instructions (see below).
3. The full texts of LGPL-2 (JavaScriptCore `COPYING.LIB`), LGPL-2.1, WebKit's
   Apple BSD notice and Apache-2.0.
4. The license files of every library linked into the Bun runtime, at the
   revision Bun builds or the attribution revision marked in each entry. Identical texts are printed once.

`scripts/bun-runtime-licenses.json` pins the inputs of item 4: 200 components
and 314 license files. Each entry names a raw file at a Git commit, or a member
of a crates.io or npm archive whose own SHA-256 is recorded. The entries come
from:

- Bun build dependencies (BoringSSL, Highway, lol-html, ls-qpack, lsquic,
  rust-argon2 and TinyCC), and attribution for libraries Bun now ports
  using the previously linked revisions marked `pinnedBy: "iglo.memory"`;
- the TypeScript Go notices and upstream license files from Bun’s lint
  conformance suite for its checker, lint and formatting code;
- the license files of code bundled in JavaScriptCore, WTF and bmalloc at the
  pinned WebKit commit (simdutf, fast_float, dtoa, zmij, SIMDe, Zydis,
  Temporal, ICU headers, mimalloc);
- ICU 79.1 for the ICU 79 data and derived code on Linux;
- the Rust standard library of Bun's pinned nightly toolchain;
- the crates.io crates linked into `bun_runtime` and into the Rust standard
  library on any release target, pinned by `Cargo.lock` checksums;
- the npm packages in Bun's browser polyfills, pinned by
  `src/node-fallbacks/bun.lock` integrity hashes;
- the Node.js license (Bun compiles against the Node.js 26.12.1 headers);
- code in Bun's repository with its own license, and the credits in Bun's
  `LICENSE.md` that Bun does not pin (esbuild, uucode, libbase64, LLVM
  libc++abi). Bun records the libc++abi tag; the other three are pinned at the
  upstream commit current on 2026-12-03 and marked `pinnedBy: "iglo.memory"`.

Nine npm packages ship no license file; their entry prints the license section
of their README. `blake2b_simd` ships none either; its entry uses the license
files of its repository at the packaged commit. `selectors` has no license file
anywhere; its source files state MPL-2.0, so its entry prints the MPL-2.0 text
from servo/servo, also marked `pinnedBy: "iglo.memory"`. ICU's
`icu4c/LICENSE` is a symlink, so the ICU entry pins the repository's root
`LICENSE`.

Not reproduced: SQLite (public domain, Linux only), libuv and Tigerbeetle's I/O
code (Windows builds only), the macOS system ICU and C++ runtime, and the
statically linked libstdc++ and libgcc on Linux (GCC Runtime Library
Exception).

### Updating for a new Bun version

1. Update the Bun pins, sizes and digests in `scripts/third-party-notices.ts`
   with the version in `scripts/build.sh`.
2. Regenerate the manifest. It needs Git, Cargo, an authenticated `gh` and
   network access, and writes a shallow Bun checkout to the work directory:

   ```sh
   bun scripts/bun-runtime-licenses.ts "$TMPDIR/bun-licenses"
   ```

   It reads Bun's dependency pins, runs `cargo metadata` for the four metadata
   targets, verifies every archive against Bun's lockfiles, and stops on any
   component without a license file. Review the diff of the JSON file.

3. Run `sh scripts/build.sh`. The build refuses a WebKit pin that does not
   match Bun's `WEBKIT_VERSION`, and a manifest made for another Bun commit.

## LGPL compliance

JavaScriptCore, WTF and bmalloc (LGPL-2, some files LGPL-2.1) and TinyCC
(LGPL-2.1) are statically linked into the Bun runtime in every executable.
Bun's license page explains how to rebuild Bun against a modified WebKit. It
says nothing about executables made with `bun build --compile`, and no Bun
maintainer has addressed it ([oven-sh/bun#25931](https://github.com/oven-sh/bun/issues/25931)
is open with no reply). We meet section 6 of both licenses this way:

- **Notice and license texts.** The notices name the LGPL components, say that
  they may be modified, relinked and reverse engineered for debugging, and
  carry the LGPL-2 and LGPL-2.1 texts. The MIT license of iglo.memory permits
  the same.
- **Materials for relinking (section 6a).** The notices name the exact
  oven-sh/WebKit, oven-sh/tinycc and oven-sh/bun commits. The complete
  iglo.memory source, lockfile and build scripts are public under MIT at every
  release tag. `IGLO_MEMORY_BUN=/path/to/bun sh scripts/build.sh` rebuilds the
  executable with any Bun executable, for example one built against a modified
  JavaScriptCore; `bun build --compile` embeds the Bun that runs it.
  `BUN_BE_BUN=1 dist/iglo.memory --version` prints the embedded Bun version.
- **Written offer (LGPL-2 section 6(b), LGPL-2.1 section 6(c)).** We point to
  these materials instead of shipping them with the executable. So Bartek
  Igielski, the copyright holder in `LICENSE`, offers in the notices the
  complete corresponding source of oven-sh/WebKit, oven-sh/tinycc and
  oven-sh/bun at the pinned commits, and of iglo.memory at the release tag
  with its locked npm dependencies. The offer lasts at least three years after
  we last distribute that release, costs no more than performing the
  distribution, and is requested through a GitHub issue.

### Compliance assessment

- We do not ship object files of Bun or of iglo.memory. They are not needed:
  the full iglo.memory source is public, and rebuilding it with a modified Bun
  produces the relinked executable.
- We do not host the WebKit, TinyCC or Bun sources ourselves. The notices point
  to the upstream commits on GitHub. The written offer covers every source
  needed to relink, so it still holds if those repositories disappear; keeping
  it means keeping copies of the pinned commits. Attaching the sources to each
  release would remove that duty; WebKit's tree alone has over 460,000 files,
  and we have not done it.
- The notices carry license files, not per-file copyright headers. WebKit and
  other components have BSD-licensed files whose headers name further
  copyright holders. Collecting every header of every compiled file would need
  Bun's full build graph; we have not done it.
- MPL-2.0 crates (cssparser, dtoa-short, selectors) are unmodified; the notices
  give their license text and crates.io source.

On 2026-12-03 the evaluation corpus use was extended for the third held-out
set ([corpus-heldout3.json](evaluation/corpus-heldout3.json)): Fastify
`docs/Guides` except `Ecosystem.md` (19 files) and the rest of uv
`docs/concepts` (15 files), at the
same pinned commits as the rows above and under the same license files. Fastify
is MIT; uv is MIT OR Apache-2.0. No added file carries its own license terms.
The use is unchanged: evaluation corpus only, materialized locally and never
distributed with iglo.memory.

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
