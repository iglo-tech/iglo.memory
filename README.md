# iglo.memory

Searchable project memory for your coding agent.

Keep what your project knows as plain Markdown in the repository: how things
work, and why decisions were made. `iglo.memory` lets an agent (or you) ask a
question in plain words and get back the passages that answer it, even when
the note uses different words than the question.

It is one command-line tool. There is no server, database or background
process. Results come back as JSON, so agents can read them directly.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/iglo-tech/iglo.memory/main/install.sh | sh
```

This installs `iglo.memory` to `~/.local/bin`. If that folder isn't on your
`PATH`, the installer prints the line to add. Check it with
`iglo.memory --version`. Works on Linux (x64 and arm64, glibc) and macOS (Intel
and Apple silicon). See [other install options](#other-install-options).

You also need an [OpenRouter API key](https://openrouter.ai/settings/keys) with
credit on the account. OpenRouter bills each request; the embedding,
query-rewriting and reranking models are all paid.

## Quick start

Inside any Git repository, run `init` yourself in a terminal. It creates
`.agent/` and asks for your OpenRouter key once, with input hidden. Without a
terminal it fails with `API_KEY_MISSING`. After that, you and your agents can
run `prepare` and `search` without prompts.

```sh
iglo.memory init
```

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

Index your notes, then search them:

```sh
iglo.memory prepare
iglo.memory search "How do refresh tokens work?"
```

`prepare` reports what it indexed:

```json
{
  "project": "my-app",
  "preparedAt": "2026-11-30T18:23:57.894Z",
  "documents": 1,
  "chunks": 3,
  "reusedVectors": 0,
  "embeddedVectors": 3
}
```

`search` returns the best matching passages, best first:

```json
{
  "query": "How do refresh tokens work?",
  "responseVersion": 2,
  "scoreKind": "ordinal",
  "retrievalRevision": "qwen-luna-voyage-v2",
  "preparedAt": "2026-11-30T18:23:57.894Z",
  "results": [
    {
      "score": 1,
      "passageId": "sha256:fb8952093c92…",
      "source": ".agent/knowledge/auth.md",
      "heading": "Refresh tokens",
      "startLine": 8,
      "endLine": 13,
      "snippet": "## Refresh tokens\n\nWhen the access token expires, the web client calls …",
      "snippetSpan": { "start": 172, "end": 436, "startLine": 8, … }
    },
    { "score": 0.5, "source": ".agent/knowledge/auth.md", "heading": "Sessions", … }
  ]
}
```

That is real output from a repository named `my-app` with just this note,
shortened where you see `…`.

## Is it a good fit?

Use it when:

- your agent keeps re-asking (or re-discovering) things the team already wrote
  down;
- you want that knowledge versioned in Git, next to the code;
- you want search by meaning, not only exact words.

Look elsewhere when:

- your notes must never leave your machine. Search uses hosted models (see
  [Privacy](#privacy));
- you need exact text matches across all files. `grep` or `rg` does that
  better, offline;
- you want automatic indexing, a UI, or one shared index for many repositories.

## Use it with your agent

Add something like this to your `AGENTS.md`, `CLAUDE.md` or similar:

```markdown
## Project memory

- Before answering questions about how this project works or why it was built
  this way, run `iglo.memory search "<question>"` and read `results`.
- Save lasting knowledge in `.agent/knowledge/` and decisions in
  `.agent/decisions/`. Run `iglo.memory prepare` after changing them.
```

Each result gives the file (`source`), its `heading`, the line range
(`startLine`–`endLine`) and a `snippet` of up to 400 characters. `score` is the
rank (1, then 0.5, 0.333…), not a confidence. An empty `results` list means
nothing relevant was found.

## Commands

Run them from anywhere inside your repository.

| Command                                | What it does                                                        |
| -------------------------------------- | ------------------------------------------------------------------- |
| `iglo.memory init`                     | Creates `.agent/` and its config. Asks for your key if none is set. |
| `iglo.memory prepare`                  | Indexes your notes. Run it again after you change them.             |
| `iglo.memory search "<question>"`      | Finds up to 8 passages that answer the question.                    |
| `iglo.memory status`                   | Shows what is in the index. Makes no network calls.                 |
| `iglo.memory gc`                       | Deletes leftover index files that are no longer used.               |
| `iglo.memory init --reset-credentials` | Replaces your saved OpenRouter key.                                 |
| `iglo.memory --version`                | Prints the installed version.                                       |

Every command prints one JSON object. Errors print
`{"error":{"code":"…","message":"…"}}` and exit with status 1. See
[Troubleshooting](#troubleshooting).

## How it works

- Only `.agent/knowledge/**/*.md` and `.agent/decisions/**/*.md` are indexed.
  `.agent/inbox/` is for rough notes and is skipped. Your notes are never edited.
- `prepare` splits notes into passages by heading and stores them in
  `.agent/memory-index/`. Unchanged passages are reused, so reruns are cheap.
- `search` reads only that index, so run `prepare` after editing notes. It
  mixes keyword and meaning-based matching, tries a few rephrasings of your
  question, then a hosted model picks the best passages.
- All models run on OpenRouter, not on your machine. See [Privacy](#privacy).
- Each Git worktree has its own index. Committing it lets teammates and CI
  search without running `prepare` (with the default model, each passage's vector takes about 16 KiB);
  otherwise add it to `.gitignore`.

Details: [how it works](docs/how-it-works.md).

## Privacy

Everything below goes through [OpenRouter](https://openrouter.ai), which passes
it to the company that runs each model. Their data policies apply.

- **`prepare`** sends each new or changed passage for embedding
  (`qwen/qwen3-embedding-8b`). Each passage includes your project name, file
  path and headings.
- **`search`** sends your question (and rephrasings generated from it) for
  embedding, and your question to a query-rewriting model
  (`openai/gpt-5.6-luna`). It then sends your question plus up to 40 complete
  candidate passages (with project name, path and headings) to a reranking
  model (`voyageai/rerank-2.5`).

Never sent: files outside the two indexed folders, including `.agent/inbox/`.
`prepare` does not resend passages that have not changed. `init`, `status` and
`gc` make no network calls, and neither does searching an empty index. The tool
sends nothing anywhere except OpenRouter.

Your key is stored outside the repository, in
`~/.config/iglo.memory/credentials.json`, readable only by your user. Setting
`OPENROUTER_API_KEY` overrides it.

**Never put secrets in indexed Markdown.** Anything there can be sent to these
models.

## Configuration

`init` creates `.agent/memory.json`. You usually don't need to change it.

```json
{
  "project": "my-app",
  "embedding": {
    "model": "qwen/qwen3-embedding-8b"
  }
}
```

- `project`: a name added to each passage as context. It defaults to the
  repository folder name.
- `embedding.model`: the OpenRouter embedding model.

After changing either value, run `iglo.memory prepare` again. Every passage is
re-embedded.

Your API key:

- `init` asks for it once (input is hidden) and saves it for all your
  repositories.
- `iglo.memory init --reset-credentials` replaces it.
- `OPENROUTER_API_KEY` overrides the saved key without changing it. Use it in
  CI or other non-interactive setups.

`prepare` and `search` never prompt. The tool never runs on its own; to keep the
index fresh, run `prepare` from your own cron job or Git hook
([example](docs/how-it-works.md#keeping-the-index-fresh)).

## Troubleshooting

| Error code                | What it means                                                           | What to do                                                                                                                                                                           |
| ------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `REPOSITORY_INVALID`      | You are not inside a Git repository.                                    | `cd` into your repository and retry.                                                                                                                                                 |
| `CONFIG_INVALID`          | `.agent/memory.json` is missing or broken.                              | Run `iglo.memory init`, or fix the JSON (see [Configuration](#configuration)).                                                                                                       |
| `ARGUMENT_INVALID`        | Unknown command, or a bad or missing search question.                   | Check the [commands](#commands). Quote the question. It cannot start with `-`.                                                                                                       |
| `INDEX_NOT_READY`         | This worktree has no index yet.                                         | Run `iglo.memory prepare`.                                                                                                                                                           |
| `INDEX_INVALID`           | The index is damaged or incomplete.                                     | Run `iglo.memory prepare`.                                                                                                                                                           |
| `INDEX_INCOMPATIBLE`      | The index was built with other settings or by an older version.         | Run `iglo.memory prepare`.                                                                                                                                                           |
| `INDEX_BUSY`              | Another `prepare`, `search`, `status` or `gc` is using the index.       | Wait for it to finish and retry.                                                                                                                                                     |
| `INDEX_WRITE_FAILED`      | `prepare` or `gc` could not write to `.agent/memory-index/`.            | Check folder permissions and free disk space, then run `prepare`.                                                                                                                    |
| `SOURCE_INVALID`          | A note could not be read.                                               | Look for symlinks (not allowed), unreadable files or files that are not UTF-8 in the indexed folders.                                                                                |
| `API_KEY_MISSING`         | No OpenRouter key is set.                                               | Run `iglo.memory init` in a terminal, or set `OPENROUTER_API_KEY`.                                                                                                                   |
| `CREDENTIALS_INVALID`     | The saved key file, or its folder, is broken or has unsafe permissions. | Fix permissions: `chmod 700 ~/.config/iglo.memory && chmod 600 ~/.config/iglo.memory/credentials.json`. Or delete the broken file and run `init` again, or set `OPENROUTER_API_KEY`. |
| `CREDENTIALS_SAVE_FAILED` | The key could not be saved.                                             | Check free disk space and the permissions of `~/.config/iglo.memory`, then run `init` again.                                                                                         |
| `SETUP_REQUIRES_TTY`      | `--reset-credentials` was run without a terminal.                       | Run it in an interactive terminal.                                                                                                                                                   |
| `SETUP_CANCELLED`         | You cancelled the key prompt.                                           | Nothing changed. Run `init` again when ready.                                                                                                                                        |
| `EMBEDDING_FAILED`        | The embedding request to OpenRouter failed.                             | Check your key, credit and network. If you changed `embedding.model`, check that name.                                                                                               |
| `EXPANSION_FAILED`        | The query-rewriting request failed.                                     | Check your key, credit and network, and OpenRouter status, then retry.                                                                                                               |
| `RERANK_FAILED`           | The reranking request failed.                                           | Check your key, credit and network, and OpenRouter status, then retry.                                                                                                               |
| `SEARCH_TIMEOUT`          | Search took longer than 30 seconds.                                     | Retry.                                                                                                                                                                               |
| `QUERY_TOO_LARGE`         | The question is too long.                                               | Ask a shorter question.                                                                                                                                                              |
| `INTERNAL_ERROR`          | Something unexpected failed.                                            | Retry. If it keeps happening, [open an issue](https://github.com/iglo-tech/iglo.memory/issues).                                                                                      |

Errors from OpenRouter also include `stage` (`embedding`, `expansion` or
`rerank`) and `reason` (`transport`, `rate_limit`, `provider`,
`invalid_response` or `budget`). Temporary network errors and rate limits are
retried automatically before you see an error.

## Other install options

- **Pin a version:** `IGLO_MEMORY_VERSION=v0.1.0` before `sh`.
- **Choose a folder:** `IGLO_MEMORY_INSTALL_DIR=/some/bin` before `sh`.
- **Manual download:** each
  [release](https://github.com/iglo-tech/iglo.memory/releases) has
  `iglo.memory-<os>-<arch>.tar.gz` files (`linux-x64`, `linux-arm64`,
  `darwin-x64`, `darwin-arm64`) and a `SHA256SUMS` file. Check the sum, unpack,
  and put `iglo.memory` on your `PATH`.

The installer checks the download's SHA-256 before installing. It needs `curl`
or `wget`, `tar`, and `sha256sum` or `shasum`. x64 builds need a CPU with AVX2.
Alpine and other musl-based Linux systems are not supported. To build from
source, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Migrating from iglo.mem

The tool used to be called `iglo.mem`. Your old key at
`~/.config/iglo.mem/credentials.json` keeps working: it is read when the new
file does not exist, and `init` tells you which file it uses. To move the key to
the new location, run:

```sh
iglo.memory init --reset-credentials
```

Then delete the old file. [Moving it by hand](docs/how-it-works.md#moving-a-key-saved-by-iglomem)
also works.

## Prior art

iglo.memory is modeled on [QMD](https://github.com/tobi/qmd) and differs from it
on purpose:

- The index is a snapshot in each worktree under `.agent/memory-index/`, which
  can be committed, rather than a user-level index by default.
- One explicit `prepare` command scans and embeds; `search` never refreshes the
  index.
- Embeddings, query expansion and reranking run remotely through OpenRouter,
  not on local models.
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
- [Contributing](CONTRIBUTING.md): build, tests and QA.
- [Reproducing verification](docs/verification.md) and the
  [third-party license record](docs/third-party.md).
