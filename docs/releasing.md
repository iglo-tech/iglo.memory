# Releasing

Releases are GitHub Releases built by
[`release.yml`](../.github/workflows/release.yml). Users install them with
[`install.sh`](../install.sh). Nobody uploads assets by hand.

## Assets

Each release has two tarballs, `THIRD_PARTY_NOTICES.txt`, and one `SHA256SUMS`
file (in `sha256sum` format) that covers all of them:

| Asset                             | Built and verified on          |
| --------------------------------- | ------------------------------ |
| `iglo.memory-linux-x64.tar.gz`    | `ubuntu-24.04` (x86_64, glibc) |
| `iglo.memory-darwin-arm64.tar.gz` | `macos-15` (Apple silicon)     |

These are the owner's machines. There are no Intel Mac (darwin-x64) or arm64
Linux builds; `install.sh` refuses those platforms with a message naming the
supported ones ([decision](decisions.md#release-platforms-2026-12-04)).

Each tarball holds the executable `iglo.memory` (mode 0755), `LICENSE`,
`NOTICE` and `THIRD_PARTY_NOTICES.txt`. The notices are identical on every
platform; the standalone asset is the same file, so the release page links it
([license record](third-party.md)). The Linux builds need glibc; musl distributions are
not supported. The linux-x64 executable uses Bun's default (non-baseline) x64 runtime,
which needs a CPU with AVX2. For each platform, `scripts/native.sh` compiles the native
lock binding natively against the pinned `node-api-headers` devDependency.

## Workflow

1. `version` reads `package.json` `version`. On a tag push it fails unless the
   tag is exactly `v<version>`. It fails if `LICENSE` or `NOTICE` is missing.
   It also runs shellcheck on the installer and release scripts.
2. `build` runs on the native runner for each platform: `scripts/check.sh` (lint,
   format, tests, typecheck; the same script `scripts/verify` runs, with
   parallel tests on both platforms and the RAM-disk test directory on Linux
   only), `scripts/build.sh`, `scripts/package.sh`, then QA.
   - `qa-cli.ts`: source command flows.
   - `qa-terminal.py`: hidden key entry, cancellation, reset and saved-key reuse,
     run against the packaged executable in PTYs.
   - `qa-clean.py`: the packaged executable in a networkless Debian container
     without Bun, Node, npm or Git. This step needs Docker, so it runs on Linux
     only.
   - `qa-install.sh`: the installer against fake assets (success, reinstall,
     tampered tarball, missing checksum). Then a real install from the
     packaged tarball, followed by `--version` (checked against `package.json`)
     and `init`, `prepare`, `search`, `status` and `gc` in a fixture repository.

   Both workflows restore the generated tokenizer JSON with `actions/cache`
   (keyed on `scripts/tokenizer-assets.ts`), so a hit makes no Hugging Face
   request; a miss downloads it, retrying 429, 5xx and network errors.

   `package.sh` also checks that the executable's architecture matches the
   platform name. It refuses to package without `LICENSE`, `NOTICE` or a
   "Bun runtime" notices section, or when the executable embeds a different
   Bun version than the notices describe. The workflow then checks the
   tarball's file list.

3. `assemble` needs both platforms. It downloads their tarballs, checks
   that their notices are byte-identical, adds that file as
   `THIRD_PARTY_NOTICES.txt`, writes `SHA256SUMS`, and installs linux-x64 from
   that combined directory.
4. `publish` runs only for a tag push, and it is the only job with
   `contents: write`. It re-checks the sums, attests build provenance for every
   file listed in `SHA256SUMS` (`actions/attest`), and runs
   `gh release create`. Notes are the curated `docs/release-notes/<tag>.md` when
   that file exists, followed by GitHub's generated change list. A tag containing
   `-` (for example `v0.2.0-rc.1`) creates a pre-release.

On a tag push, `version` also refuses a tag whose commit is not on `main`.

If any platform fails, nothing is published. There are no partial releases.
The workflow runs only on `v*` tags and manual `workflow_dispatch` runs (build
and verify without publishing). It never runs on branch pushes or pull
requests. Run checks and builds locally before tagging (see `AGENTS.md`, "CI").

## Cutting a release

Release each user-facing improvement once it lands on `main`; do not batch
changes toward 1.0.

1. Open a PR that sets `"version"` in `package.json` (for example `0.2.0`) and
   adds `docs/release-notes/v0.2.0.md` (optional, but keep it short: what to
   install, platforms, caveats). Run `scripts/verify` locally before the one
   push; merge it after CI passes.
   `iglo.memory --version` reports this value.
2. Tag the merged commit on `main` and push the tag:

   ```sh
   git switch main && git pull --ff-only
   git tag -a v0.2.0 -m v0.2.0
   git push origin v0.2.0
   ```

3. Watch the **Release executables** run. If it fails, fix the problem on
   `main`, delete the tag (`git push origin :v0.2.0 && git tag -d v0.2.0`), then
   tag again. `gh release create` refuses to replace an existing release, so
   delete a bad release before you retry.

## Verifying a release

```sh
gh release download v0.2.0 --repo iglo-tech/iglo.memory --dir "$TMPDIR/iglo-release"
cd "$TMPDIR/iglo-release" && sha256sum --check SHA256SUMS   # macOS: shasum -a 256 -c SHA256SUMS
gh attestation verify iglo.memory-linux-x64.tar.gz --repo iglo-tech/iglo.memory
IGLO_MEMORY_VERSION=v0.2.0 IGLO_MEMORY_INSTALL_DIR="$TMPDIR/iglo-bin" \
  sh -c "$(curl -fsSL https://raw.githubusercontent.com/iglo-tech/iglo.memory/main/install.sh)"
"$TMPDIR/iglo-bin/iglo.memory" --version
```

To test the installer before a release exists, point it at local assets.
`scripts/package.sh` writes a tarball, `THIRD_PARTY_NOTICES.txt` and
`SHA256SUMS` for this machine:

```sh
sh scripts/build.sh && sh scripts/package.sh dist/release
IGLO_MEMORY_DOWNLOAD_URL="file://$PWD/dist/release" IGLO_MEMORY_INSTALL_DIR="$TMPDIR/iglo-bin" sh install.sh
sh scripts/qa-install.sh dist/release   # automated version of the same check
```

The installer needs `curl`, `tar`, and `sha256sum` or `shasum`. It does not use
`wget`, which may follow a redirect from https to http, and which in some builds
(such as BusyBox) does not verify TLS certificates. Without
`IGLO_MEMORY_VERSION`, it resolves `releases/latest` to a tag once and downloads
the tarball and `SHA256SUMS` from that tag. `IGLO_MEMORY_DOWNLOAD_URL` overrides
`IGLO_MEMORY_VERSION`. It installs nothing unless the tarball's SHA-256 matches
its `SHA256SUMS` entry.
It runs the staged executable once with `--version`, then renames it into place.
The executable goes to `~/.local/bin` (override with `IGLO_MEMORY_INSTALL_DIR`).
`THIRD_PARTY_NOTICES.txt`, `LICENSE` and `NOTICE` go to
`${XDG_DATA_HOME:-~/.local/share}/iglo.memory/`. v0.1.0 tarballs have no
`LICENSE` or `NOTICE`; installing one removes those files from that directory.

On macOS, an install through curl does not add the quarantine attribute. If a
browser download is blocked by Gatekeeper, clear the attribute with
`xattr -d com.apple.quarantine iglo.memory`.
