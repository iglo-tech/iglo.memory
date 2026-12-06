# iglo.memory

Project memory for your coding agent.

Write down what your project knows, in plain Markdown, right in the repository.
Your agent asks a question in plain words and gets back the passages that
answer it, even when the note uses different words.

One command-line tool and nothing else to run: no server, no database, no
background process. Results come back as JSON, ready for your agent to read.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/iglo-tech/iglo.memory/main/install.sh | sh
```

That's it. `iglo.memory` lands in `~/.local/bin`. If that folder isn't on your
`PATH`, the installer prints the line to add, then your next step:
`iglo.memory init`. Check the install with `iglo.memory --version`, which prints
`{"version":"0.1.19"}`. Runs on Linux x64 (glibc) and macOS on Apple silicon;
other platforms can [build from source](CONTRIBUTING.md#build). See
[other install options](#other-install-options).

You also need an [OpenRouter API key](https://openrouter.ai/settings/keys) with
credit on the account. Indexing and search use paid models through OpenRouter.

## Quick start

Inside any Git repository, run this yourself, in a terminal:

```sh
iglo.memory init
```

It sets up `.agent/` and asks for your OpenRouter key once, with input hidden.
From then on, you and your agents run `prepare` and `search` with no prompts.
For scripts and tools that set up a repository without a terminal,
`iglo.memory init --no-credentials` does the same setup and never asks.

Add a first note. Later, write your own in `.agent/knowledge/` and
`.agent/decisions/`.

```sh
mkdir -p .agent/knowledge && cat > .agent/knowledge/auth.md <<'EOF'
# Authentication

## Sessions

The web client keeps a short-lived access token in memory and a refresh
token in an HttpOnly cookie. Access tokens expire after 15 minutes.

## Refresh tokens

When the access token expires, the web client calls `POST /auth/refresh`.
The server rotates the refresh token on every use and revokes the whole
token family if an old refresh token is reused. Refresh tokens expire after
30 days of inactivity.
EOF
```

Embed your notes, then ask:

```sh
iglo.memory prepare
iglo.memory search "How do refresh tokens work?"
```

`prepare` writes one small vector file per passage to `.agent/memory-vectors/`
and tells you what it did. Commit that folder with your notes: every clone and
worktree can then search at once, without running `prepare`.

```json
{
  "responseVersion": 3,
  "project": "my-app",
  "documents": 1,
  "chunks": 3,
  "items": 0,
  "written": 3,
  "removed": 0,
  "migratedFromV4": 0,
  "reusedVectors": 0,
  "cachedVectors": 0,
  "embeddedVectors": 3,
  "skippedDocuments": [],
  "cost": {
    "estimatedUsd": 0.000012,
    "capUsd": 1,
    "spentUsd": 0.000011,
    "requests": 1,
    "unknownCostRequests": 0
  }
}
```

`search` returns the passages that answer, best first:

```json
{
  "query": "How do refresh tokens work?",
  …
  "results": [
    {
      "score": 1,
      …
      "source": ".agent/knowledge/auth.md",
      "heading": "Refresh tokens",
      "startLine": 8,
      "endLine": 13,
      "snippet": "## Refresh tokens\n\nWhen the access token expires, the web client calls …",
      …
    },
    { "score": 0.5, "source": ".agent/knowledge/auth.md", "heading": "Sessions", … }
  ]
}
```

That is real output from a repository named `my-app` with just this note,
shortened where you see `…`.

## Is it a good fit?

It's built for projects whose agents keep rediscovering what the team already
wrote down. Your knowledge stays in Git, next to the code, and search works by
meaning, not just exact words.

It's not the right tool if your notes must never leave your machine (see
[Privacy](#privacy)), if you need exact text matches (`grep` or `rg` do that
offline), or if you want automatic indexing, a UI, or one index for many
repositories.

## Use it with your agent

Add this to your `AGENTS.md`, `CLAUDE.md` or similar:

```markdown
## Project memory

- Before answering questions about how this project works or why it was built
  this way, run `iglo.memory search "<question>"` and read `results`.
- Save lasting knowledge in `.agent/knowledge/` and decisions in
  `.agent/decisions/`. Run `iglo.memory prepare` after changing them, and
  commit `.agent/memory-vectors/` with the notes.
```

Each result names the file (`source`), the `heading` and the lines
(`startLine`–`endLine`), with a short `snippet`. When the snippet is cut off,
`iglo.memory get <passageId>` prints the whole passage from the note, without a
network call. A note with YAML frontmatter adds its flat keys as `metadata`,
such as `{"status": "superseded"}`: it is information for you or your agent,
never a filter, so check it before citing a note. `score` is the rank, not a
confidence. When your notes don't answer the question, search says so instead
of returning near misses: `results` is empty, `found` is `false` and `reason`
is `no_relevant_passages`. Search prefers returning a weak match to missing an
answer: when the match is weak, `confidence` is `"low"`, so check those passages
before relying on them. When search would come back empty but its best passages
come close, a small hosted model reads up to five of them and says whether one
answers the question. If one does, search returns its results with
`confidence: "low"` and `judge.status: "answered"`. A repository with no notes gives `reason: "empty_index"`
instead. `stale: true` means some notes have no committed vector yet: search
embedded them for this answer (or, if that was not possible, matched them by
words only), and `prepare` should run before the next commit. `expansion` is `off`: search uses your question as written (query
rephrasing measured no better and was turned off). If the reranker fails
for a reason a retry can fix (network, timeout, rate limit, provider outage),
search still returns passages, unreranked, with `confidence: "unrated"` and a
`degraded` list saying what failed; other rerank failures are errors. Every field is described in
[how it works](docs/how-it-works.md#search).

For agents that load skills, copy
[`docs/agent-skill/iglo-memory/`](docs/agent-skill/iglo-memory/SKILL.md) into
your agent's skills folder. It covers the commands, how to read `found`,
`confidence`, `judge`, `degraded` and `metadata`, what to do for each error code, and what
each `.agent/` folder is for.

## Commands

Run them from anywhere inside your repository.

| Command                                           | What it does                                                        |
| ------------------------------------------------- | ------------------------------------------------------------------- |
| `iglo.memory init`                                | Creates `.agent/` and its config. Asks for your key if none is set. |
| `iglo.memory init --no-credentials`               | The same setup, never asking for a key (for scripts and tools).     |
| `iglo.memory prepare`                             | Embeds new or changed notes into `.agent/memory-vectors/`.          |
| `iglo.memory search "<question>"`                 | Finds up to 8 passages that answer the question.                    |
| `iglo.memory search --path <prefix> "<question>"` | Searches only files under a path, such as `.agent/decisions`.       |
| `iglo.memory search -n <k> "<question>"`          | Returns at most `k` passages (1 to 8).                              |
| `iglo.memory get <passageId>...`                  | Prints whole passages from search results. No network calls.        |
| `iglo.memory status`                              | Shows the index and what `prepare` would add. No network calls.     |
| `iglo.memory gc`                                  | Deletes vector files your notes no longer use.                      |
| `iglo.memory gc --all-profiles`                   | Also deletes vectors of other embedding models or settings.         |
| `iglo.memory init --reset-credentials`            | Replaces your saved OpenRouter key.                                 |
| `iglo.memory --version`                           | Prints the installed version.                                       |
| `iglo.memory --help`                              | Lists the commands. `-h` and `help` work too.                       |

To search for a question that starts with `-`, put `--` before it:
`iglo.memory search -- "-v flag meaning"`. `--path` is relative to the
repository root and can be repeated; a path with no indexed notes under it is
an error (`PATH_NOT_FOUND`), not an empty answer. `-n` only shortens the list.
[Scope and result count](docs/how-it-works.md#scope-and-result-count). In a terminal, `prepare` shows its
progress on stderr.

Every command prints one JSON object. Errors print
`{"error":{"code":"…","message":"…","action":"…","retryable":…}}` and exit with
status 1: `message` says what happened, `action` what to do, and `retryable`
whether running it again may help (then `retryAfterSeconds` says when). See
[Troubleshooting](#troubleshooting).

## How it works

- Markdown files in `.agent/knowledge/` and `.agent/decisions/` are indexed.
  `.agent/inbox/` is for rough drafts and stays out. Your notes are never
  edited.
- `prepare` writes each passage's vector as its own small file under
  `.agent/memory-vectors/`, named by its content. Unchanged passages keep their
  file, so reruns are quick and cheap, and two branches that change notes merge
  without conflicts. Commit the folder with your notes. `init` marks it binary
  in `.gitattributes`.
- `search` and `status` read the notes and build the word index and the
  vector table in memory at startup (about half a second for 60 notes; see
  [limits](docs/how-it-works.md#index)). They never write to the repository.
- Every paid call (embeddings, rephrasings, ordering) is cached in your user
  cache folder and shared by all worktrees. A passage or question is paid for
  once; repeating it is free and returns the same result.
- Before it sends anything, `prepare` estimates what the uncached passages will
  cost and stops at $0 spent above $1 (`IGLO_MEMORY_PREPARE_MAX_USD`). A
  document the provider refuses is skipped and listed, not fatal.
  [Cache and spending](docs/how-it-works.md#paid-call-cache).
- `search` matches words and meaning and lets a hosted model put the best
  passages first. All of it runs through OpenRouter. A note edited since the
  last `prepare` is still found: search embeds its new passages on the fly,
  into your user cache only, when that costs at most $0.01
  (`search.autoEmbedCapUsd`), and reports `stale: true`.
- `init` puts an empty `.gitkeep` in `.agent/knowledge/` and
  `.agent/decisions/` so Git keeps both folders. Set up with an older version?
  Run `iglo.memory init` once and commit the two `.gitkeep` files. Otherwise,
  when a folder's last note is deleted, Git drops the folder for teammates and
  their `prepare` fails with `SOURCE_MISSING`.

The full picture: [how it works](docs/how-it-works.md).

## Privacy

Everything below goes through [OpenRouter](https://openrouter.ai), which passes
it to the company that runs each model. Their data policies apply.

- **`prepare`** sends each new or changed passage for embedding, with your
  project name, file path and headings.
- **`search`** sends your question for embedding, and any passage changed
  since the last `prepare` (see above). With rephrasing on (it is off by
  default), it also sends your question to be rephrased, and the rephrasings
  and a short generated description of the topic for embedding. It also sends your question with up to 40 matching passages (with
  the same context) to put them in order. When search would otherwise come
  back empty but a passage comes close, it also sends your question and up to
  five of those passages (path, headings and text) to a small model that
  checks whether one answers it.

Never sent: files outside the two indexed folders, including `.agent/inbox/`.
`prepare` does not send unchanged passages again, and neither does `search`
once they are committed. `init`, `get`, `status` and `gc` make no network
calls, and neither does searching an empty repository. Nothing goes
anywhere except OpenRouter. See
[which model receives what](docs/how-it-works.md#what-providers-receive).

Your key stays outside the repository, in
`~/.config/iglo.memory/credentials.json`, readable only by your user.
`OPENROUTER_API_KEY` overrides it.

**Search does not filter anything.** A password, an IP or any other value in
the indexed notes is returned like any other text, and it is sent to the
providers above. Keep in the indexed folders only what you accept sending.

## Configuration

`init` creates `.agent/memory.json`. You rarely need to touch it. It holds the
`project` name (the repository folder name by default) and the
`embedding.model`. After changing either, run `iglo.memory prepare` again;
every passage is re-embedded. An optional `"search": {"autoEmbedCapUsd": 0.01}`
sets how much one search may spend embedding notes changed since the last
`prepare` (`0` turns it off). [Details](docs/how-it-works.md#configuration).

Your API key:

- `init` asks for it once (input is hidden) and saves it for all your
  repositories.
- `iglo.memory init --reset-credentials` replaces it.
- `OPENROUTER_API_KEY` overrides the saved key without changing it. Use it in
  CI and other non-interactive setups.

Environment settings:

- `IGLO_MEMORY_CACHE_DIR`: where paid results are cached (absolute path).
  Default: `$XDG_CACHE_HOME/iglo.memory`, else `~/.cache/iglo.memory`, or
  `~/Library/Caches/iglo.memory` on macOS.
- `IGLO_MEMORY_CACHE=off`: do not cache paid results.
- `IGLO_MEMORY_PREPARE_MAX_USD`: the most one `prepare` may be estimated to
  spend (default `1`).
- `IGLO_MEMORY_AUTO_EMBED_CAP_USD`: overrides `search.autoEmbedCapUsd`.

`prepare` and `search` never prompt. The tool never runs on its own. To keep the
index fresh, run `prepare` from your own cron job or Git hook
([example](docs/how-it-works.md#keeping-the-index-fresh)).

## Troubleshooting

| Error code                | What it means                                                                                                                                           | What to do                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `REPOSITORY_INVALID`      | You are not inside a Git repository.                                                                                                                    | `cd` into your repository and retry.                                                                                                                                                 |
| `CONFIG_INVALID`          | `.agent/memory.json` is missing or broken.                                                                                                              | Run `iglo.memory init`, or fix the JSON (see [Configuration](#configuration)).                                                                                                       |
| `ARGUMENT_INVALID`        | Unknown command, a bad or missing search question, a `--path` outside the repository, `-n` outside 1 to 8, or `get` without an ID.                      | Check the [commands](#commands). Quote the question. If it starts with `-`, put `--` before it.                                                                                      |
| `INDEX_INVALID`           | A folder in `.agent/memory-vectors/` is a symlink or a file, or two vector files of one model differ in length; `files` names them.                     | Do what `action` says (delete the listed file or replace the path with a real folder), then run `prepare`. A single damaged vector file is not an error: it is ignored and listed.   |
| `INDEX_BUSY`              | Another `prepare`, `search`, `status` or `gc` is using the index.                                                                                       | Wait for it to finish and retry.                                                                                                                                                     |
| `INDEX_WRITE_FAILED`      | `prepare` or `gc` could not write to `.agent/memory-vectors/`.                                                                                          | Check folder permissions and free disk space, then run `prepare`.                                                                                                                    |
| `SOURCE_INVALID`          | A note or folder could not be read; `files` names each path (repository-relative) with a `reason`.                                                      | Fix each listed path as `action` says: replace a symlink, re-save as UTF-8, or make it readable. Then run `prepare`.                                                                 |
| `SOURCE_MISSING`          | `prepare` or `gc`: a notes folder that had notes at the last `prepare` is missing. Nothing was deleted.                                                 | Restore `.agent/knowledge/` or `.agent/decisions/`. If you removed its notes on purpose, run `iglo.memory init` to recreate it, then `prepare`.                                      |
| `API_KEY_MISSING`         | No OpenRouter key is set.                                                                                                                               | Run `iglo.memory init` in a terminal, or set `OPENROUTER_API_KEY`.                                                                                                                   |
| `CREDENTIALS_INVALID`     | The saved key file, or its folder, is broken or has unsafe permissions.                                                                                 | Fix permissions: `chmod 700 ~/.config/iglo.memory && chmod 600 ~/.config/iglo.memory/credentials.json`. Or delete the broken file and run `init` again, or set `OPENROUTER_API_KEY`. |
| `CREDENTIALS_SAVE_FAILED` | The key could not be saved.                                                                                                                             | Check free disk space and the permissions of `~/.config/iglo.memory`, then run `init` again.                                                                                         |
| `SETUP_REQUIRES_TTY`      | `--reset-credentials` was run without a terminal.                                                                                                       | Run it in an interactive terminal.                                                                                                                                                   |
| `SETUP_CANCELLED`         | You cancelled the key prompt.                                                                                                                           | Nothing changed. Run `init` again when ready.                                                                                                                                        |
| `NETWORK_UNAVAILABLE`     | OpenRouter could not be reached (DNS, connection, offline).                                                                                             | Check your connection, DNS and proxy, then retry.                                                                                                                                    |
| `TLS_FAILED`              | The secure connection failed its certificate check.                                                                                                     | Check the system clock and CA certificates. Behind an HTTPS-inspecting proxy, set `NODE_EXTRA_CA_CERTS`.                                                                             |
| `API_KEY_REJECTED`        | OpenRouter rejected your key (HTTP 401 or 403).                                                                                                         | `keySource` says which key. Fix or unset `OPENROUTER_API_KEY`, or run `iglo.memory init --reset-credentials`.                                                                        |
| `CREDITS_EXHAUSTED`       | Your OpenRouter account or key is out of credits (HTTP 402).                                                                                            | Add credits, or raise the key's limit, on openrouter.ai.                                                                                                                             |
| `RATE_LIMITED`            | OpenRouter rate-limited you (HTTP 429).                                                                                                                 | Wait `retryAfterSeconds`, then retry.                                                                                                                                                |
| `PROVIDER_UNAVAILABLE`    | OpenRouter or the model's provider is failing (HTTP 5xx).                                                                                               | Retry after `retryAfterSeconds`; check status.openrouter.ai.                                                                                                                         |
| `PROVIDER_TIMEOUT`        | The provider did not answer in time.                                                                                                                    | Retry.                                                                                                                                                                               |
| `MODEL_UNAVAILABLE`       | The provider does not serve the model (HTTP 404; an unknown model's HTTP 400 is recognized only by `prepare`, search reports it as `EMBEDDING_FAILED`). | For the embedding model, fix `embedding.model` and run `prepare`. Otherwise update iglo.memory.                                                                                      |
| `EMBEDDING_FAILED`        | The provider refused the embedding request or sent an invalid reply.                                                                                    | If `retryable`, retry. Otherwise check `embedding.model`.                                                                                                                            |
| `EXPANSION_FAILED`        | Rephrasing (off by default) failed or returned an invalid reply.                                                                                        | If `retryable`, retry. Otherwise update iglo.memory.                                                                                                                                 |
| `RERANK_FAILED`           | The request that orders the results failed.                                                                                                             | If `retryable`, search still answers, unreranked, and lists it in `degraded`; retry later. Otherwise search fails: update iglo.memory.                                               |
| `JUDGE_FAILED`            | The answer judge failed.                                                                                                                                | Search abstains and lists it in `degraded`. If `retryable`, retry.                                                                                                                   |
| `SEARCH_TIMEOUT`          | Search took longer than 30 seconds.                                                                                                                     | Retry.                                                                                                                                                                               |
| `QUERY_TOO_LARGE`         | The question is too long.                                                                                                                               | Ask a shorter question.                                                                                                                                                              |
| `PATH_NOT_FOUND`          | `search --path` was given a prefix with no indexed notes at or under it.                                                                                | Check the prefix: relative to the repository root, case-sensitive, such as `.agent/decisions`. Or search without `--path`.                                                           |
| `PASSAGE_NOT_FOUND`       | `get` was given an ID that is not in the notes, or not a passage ID. IDs change when a note is edited and vanish when it is deleted.                    | Search again and use the `passageId` it returns.                                                                                                                                     |
| `COST_CAP_EXCEEDED`       | `prepare` estimated more than its spending cap. Nothing was sent.                                                                                       | Check `estimatedUsd` in the error. Raise `IGLO_MEMORY_PREPARE_MAX_USD`, or prepare fewer new notes at a time.                                                                        |
| `SETTING_INVALID`         | An `IGLO_MEMORY_*` environment setting has a bad value.                                                                                                 | `IGLO_MEMORY_CACHE` is `on` or `off`, `IGLO_MEMORY_CACHE_DIR` an absolute path, `IGLO_MEMORY_PREPARE_MAX_USD` and `IGLO_MEMORY_AUTO_EMBED_CAP_USD` numbers like `0.5`.               |
| `INTERNAL_ERROR`          | Something unexpected failed.                                                                                                                            | Retry. If it keeps happening, [open an issue](https://github.com/iglo-tech/iglo.memory/issues).                                                                                      |

Errors from OpenRouter also include `stage` (`embedding`, `expansion`,
`rerank` or `judge`) and a `reason`. Temporary network errors and rate limits
are retried automatically before you see an error. Every code, with its
`reason` values, is in [how it works](docs/how-it-works.md#errors).

## Other install options

Set these before `sh`:

- **Pin a version:** `IGLO_MEMORY_VERSION=v0.1.19`.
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
[verifying a release](docs/releasing.md#verifying-a-release).

The installer installs nothing unless the download's SHA-256 matches. It needs
`curl` (not `wget`), `tar`, and `sha256sum` or `shasum`. The Linux build needs a
CPU with AVX2. Alpine and other musl-based Linux systems are not supported, and
on Intel Macs or arm64 Linux the installer stops with a message naming the
supported platforms. To
build from source, see [CONTRIBUTING.md](CONTRIBUTING.md).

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
[release notes](docs/release-notes/v0.2.0.md).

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
[Moving it by hand](docs/how-it-works.md#moving-a-key-saved-by-iglomem) also
works.

If you get `CREDENTIALS_INVALID` while only the old file exists, the old file
or its folder is damaged or has unsafe permissions. The simplest fix is
`iglo.memory init --reset-credentials`: it saves your key in the new location
and never reads the old file. Or fix the old permissions:

```sh
chmod 700 ~/.config/iglo.mem && chmod 600 ~/.config/iglo.mem/credentials.json
```

## Prior art

iglo.memory is modeled on [QMD](https://github.com/tobi/qmd) and differs from it
on purpose:

- The vectors live in the repository under `.agent/memory-vectors/` and are
  committed with the notes, rather than in a user-level index as QMD does by
  default.
- One explicit `prepare` command embeds and writes the vectors; `search` never
  writes to the repository.
- Embeddings and reranking run remotely through OpenRouter, not on local
  models.
- There is no daemon or MCP server, and it ships as a single self-contained
  executable.

See [provenance and prior art](docs/decisions.md#provenance-and-prior-art).

## More

- [How it works](docs/how-it-works.md): indexing, search, the index files,
  credential storage and limits.
- [Design decisions](docs/decisions.md): why it works this way.
- [Retrieval design](docs/retrieval-v2-design.md) and
  [provider contracts](docs/retrieval-contracts.md).
- [Roadmap candidates](docs/roadmap.md).
- [Contributing](CONTRIBUTING.md): build, tests and QA, and
  [releasing](docs/releasing.md).
- [Reproducing verification](docs/verification.md) and the
  [third-party license record](docs/third-party.md).

## License

iglo.memory is released under the [MIT License](LICENSE). [NOTICE](NOTICE)
keeps the copyright notice of QMD, the project it is modeled on.
