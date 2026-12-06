# Installing and upgrading

The [README](../README.md#quick-start) has the one-line install. This page
has the other ways to install, and what to do when you upgrade.

The one-line installer puts `iglo.memory` in `~/.local/bin`. If that folder is
not on your `PATH`, it prints the line to add. `iglo.memory --version` prints
the installed version. It runs on Linux x64 (glibc) and macOS on Apple
silicon; other platforms can [build from source](../CONTRIBUTING.md#build).

## Other install options

Set these before `sh`:

- **Pin a version:** `IGLO_MEMORY_VERSION=v0.3.0`.
- **Choose a folder:** `IGLO_MEMORY_INSTALL_DIR=/some/bin`.
- **Install from your own copy:** `IGLO_MEMORY_DOWNLOAD_URL` points at a folder
  (`https://` or `file://`) holding the tarballs and `SHA256SUMS`. It overrides
  `IGLO_MEMORY_VERSION`.

Or download by hand: each
[release](https://github.com/iglo-tech/iglo.memory/releases) has
`iglo.memory-<os>-<arch>.tar.gz` files (`linux-x64` and `darwin-arm64`),
`THIRD_PARTY_NOTICES.txt` and a `SHA256SUMS` file. Check the sum, unpack, and put `iglo.memory` on your `PATH`. Each tarball
holds the executable, `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.txt`; the
installer copies the last three to `~/.local/share/iglo.memory/`. Each file in
`SHA256SUMS` also carries build provenance you can check with
`gh attestation verify`; see
[verifying a release](releasing.md#verifying-a-release).

The installer installs nothing unless the download's SHA-256 matches. It needs
`curl` (not `wget`), `tar`, and `sha256sum` or `shasum`. The Linux build needs a
CPU with AVX2. Alpine and other musl-based Linux systems are not supported, and
on Intel Macs or arm64 Linux the installer stops with a message naming the
supported platforms. To
build from source, see [CONTRIBUTING.md](../CONTRIBUTING.md).

## Upgrading to v0.3.0

Nothing to do: install the new version. Existing repositories keep their
folders, vectors and configuration. See the
[release notes](release-notes/v0.3.0.md) for what is new.

## Upgrading from v0.1.x

v0.2.0 keeps vectors in `.agent/memory-vectors/`, committed with your notes,
instead of the ignored `.agent/memory-index/`. In each repository, run once:

```sh
iglo.memory prepare
git add .agent/memory-vectors .gitattributes && git commit -m "Commit memory vectors"
```

`prepare` moves every vector of the old index into the new folder without a
network call (`migratedFromV4` counts them), then deletes `.agent/memory-index/`
and adds `.agent/memory-vectors/** binary -diff` to `.gitattributes`. You can
drop `.agent/memory-index/` from `.gitignore`. Until then, `search` still works:
it embeds what the new folder lacks (within `search.autoEmbedCapUsd`) and reports
`stale: true`.

Every command's JSON now carries `responseVersion: 3`. `preparedAt` is gone;
`search` and `status` report `index` and `stale` instead. See the
[release notes](release-notes/v0.2.0.md).

## Migrating from iglo.mem

The tool used to be called `iglo.mem`. Your old key at
`~/.config/iglo.mem/credentials.json` keeps working: it is read when the new
file does not exist. To move it, run:

```sh
iglo.memory init
```

`init` copies the key to `~/.config/iglo.memory/credentials.json` (private to
you, like the old one), only if that file does not exist yet, and says so. It
leaves the old file alone, so an older `iglo.mem` binary keeps working; delete
it once nothing needs it. `iglo.memory status` shows `credentials.source:
"legacy"` while the old file is still the one in use.
[Moving it by hand](how-it-works.md#moving-a-key-saved-by-iglomem) also
works.

If you get `CREDENTIALS_INVALID` while only the old file exists, the old file
or its folder is damaged or has unsafe permissions. The simplest fix is
`iglo.memory init --reset-credentials`: it saves your key in the new location
and never reads the old file. Or fix the old permissions:

```sh
chmod 700 ~/.config/iglo.mem && chmod 600 ~/.config/iglo.mem/credentials.json
```
