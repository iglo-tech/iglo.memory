# <img src="assets/mark.svg" width="36" height="36" align="center" alt=""> iglo.memory

Project memory for coding agents. Agents write it, agents read it.

A coding agent starts every session knowing nothing about your project. It
rediscovers the same conventions, asks the same questions, and repeats
mistakes earlier sessions already learned from.

iglo.memory fixes that with the simplest thing that works: notes in plain
Markdown, in your repository. Nobody writes them by hand. The agent saves what
it learns as notes and indexes them with `iglo.memory prepare`. Later, an
agent asks a question in plain words and gets back the passages that answer
it, even when the note uses different words. When the notes don't answer, it
says so. The agent decides what to save and when to search.

You install it, run `init` once with your key, and review the notes the agent
commits, like any other change.

One small binary. No server, no database, no Docker, no local model.

```sh
iglo.memory search "How do refresh tokens work?"
```

## What you get

- **Notes in your repository.** The agent writes plain Markdown files next to
  the code. You can review them in pull requests, they have history, and they
  travel with every clone.
- **Search by meaning.** A question finds the passage that answers it, not
  only the one that repeats its words. Exact names and identifiers still match.
- **An honest "I don't know".** When nothing in the notes answers, search
  returns no results instead of near misses, so the agent doesn't guess.
- **Ready in every clone.** The search index is committed next to the notes.
  A fresh clone, a new worktree or a CI job can search at once, with nothing
  to rebuild. Two branches that change notes merge without conflicts.
- **Nothing to run.** One executable. It does its work and exits. No
  background process, no port, no container.
- **Made for agents.** Every command prints one JSON object. Every error has a
  stable code and says what to do next.
- **Spending you control.** Paid results are cached, so nothing is paid for
  twice. `prepare` estimates its cost first and stops before it spends more
  than $1. A search costs about $0.0005.

## How it compares

|                                        | `AGENTS.md` and `grep` | Local vector database or memory server | Hosted memory service | **iglo.memory**          |
| -------------------------------------- | ---------------------- | -------------------------------------- | --------------------- | ------------------------ |
| Search by meaning                      | No                     | Yes                                    | Yes                   | **Yes**                  |
| Knowledge lives in your repository     | Yes                    | Usually not                            | No                    | **Yes**                  |
| Works in a fresh clone or CI, no setup | Yes                    | No                                     | With an account       | **Yes**                  |
| Nothing running in the background      | Yes                    | Usually a server                       | Yes                   | **Yes**                  |
| Says when the notes don't answer       | No                     | Usually not                            | Varies                | **Yes**                  |
| Works offline                          | Yes                    | Yes, with a local model                | No                    | No                       |
| Note text stays on your machine        | Yes                    | Yes, with a local model                | No                    | No                       |
| Captures memories in the background    | No                     | Some do                                | Some do               | No, the agent saves them |

An `AGENTS.md` file is a great start, until it grows past what an agent
reads on every turn. A local vector database keeps everything on your machine,
but you run it and rebuild it on every machine. A hosted service does the
work for you, and keeps your knowledge in someone else's system.
iglo.memory keeps the knowledge in Git and borrows only the models.

The trade-offs, plainly:

- **It needs an [OpenRouter](https://openrouter.ai) API key** with credit, and
  a network connection to prepare and search.
- **Your notes are sent to model providers.** `prepare` sends new or changed
  passages for embedding. `search` sends your question and the best matching
  passages to be ranked. Tell your agent to keep in notes only what you are
  happy to send.
- **The agent writes the notes, on purpose.** Nothing records conversations in
  the background. The agent saves a note when it learns something worth
  keeping, using its file tools and `prepare`. What it saves depends on the
  instructions you give it ([teach your agent](#teach-your-agent)).

## Quick start

**1. Install.**

```sh
curl -fsSL https://raw.githubusercontent.com/iglo-tech/iglo.memory/main/install.sh | sh
```

Linux x64 and macOS on Apple silicon. [Other ways to install](docs/installing.md).

**2. Set up your repository.** Run this once, yourself, in a terminal:

```sh
iglo.memory init
```

It creates `.agent/` and asks for your
[OpenRouter key](https://openrouter.ai/settings/keys) once, with input hidden.
It works in a plain notes folder without Git too.

**3. Try it.** This is what the agent does: it writes a note, prepares it,
and searches.

```sh
cat > .agent/knowledge/auth.md <<'EOF'
# Authentication

Access tokens expire after 15 minutes. The web client then calls
`POST /auth/refresh`. The server rotates the refresh token on every use.
EOF

iglo.memory prepare
iglo.memory search "How do refresh tokens work?"
```

```json
{
  "found": true,
  "results": [
    {
      "source": ".agent/knowledge/auth.md",
      "heading": "Authentication",
      "startLine": 1,
      "endLine": 4,
      "snippet": "# Authentication\n\nAccess tokens expire after 15 minutes. The web client then calls\n`POST /auth/refresh`. The server rotates the refresh token on every use.\n"
    }
  ]
}
```

Shortened: each result also has a `passageId`, and the answer says how
confident it is. Once `.agent/` is committed with the notes, every clone can
search.

### Teach your agent

The agent decides what to save and when to search. Tell it how, in your
`AGENTS.md`, `CLAUDE.md` or rules file:

```markdown
## Project memory

- Before answering questions about how this project works or why it was built
  this way, run `iglo.memory search "<question>"` and read `results`.
- When you learn something lasting about the project, save it as a Markdown
  note: facts in `.agent/knowledge/`, decisions and their reasons in
  `.agent/decisions/`, unconfirmed observations in `.agent/inbox/`. Run
  `iglo.memory prepare` after changing notes, and commit
  `.agent/memory-vectors/` with them.
```

Agents that load skills can use [the ready-made skill](docs/agent-skill/iglo-memory/SKILL.md) instead: copy
`docs/agent-skill/iglo-memory/` into your agent's skills folder. It teaches the
commands, how to read results, and what to do about each error.

## Commands

| Command                                | What it does                                          |
| -------------------------------------- | ----------------------------------------------------- |
| `iglo.memory init`                     | Sets up `.agent/` and your key.                       |
| `iglo.memory prepare`                  | Indexes new and changed notes, after the agent edits. |
| `iglo.memory search "<question>"`      | Finds up to 8 passages that answer.                   |
| `iglo.memory get <passageId>`          | Prints a whole passage from a search result.          |
| `iglo.memory status`                   | Shows what is indexed and what `prepare` would add.   |
| `iglo.memory gc`                       | Deletes index files the notes no longer use.          |
| `iglo.memory init --reset-credentials` | Replaces your saved key.                              |
| `iglo.memory --help`                   | Lists every command and option, as JSON.              |

`search --path <folder>` searches one folder; `-n <k>` returns fewer results.
Searching never blocks, even while a long `prepare` runs. Every field of
every command is described in [how it works](docs/how-it-works.md).

## Configuration

`init` writes `.agent/memory.json`. Most projects never touch it. Everything
beyond `project` and `embedding` is optional:

```json
{
  "project": "my-app",
  "embedding": { "model": "qwen/qwen3-embedding-8b" },
  "sources": ["docs", "adr"],
  "search": { "autoEmbedCapUsd": 0.01 }
}
```

- **`sources`**: the folders to index, if the notes should live somewhere
  else, such as existing `docs`. Default: `.agent/knowledge` and
  `.agent/decisions`. Make sure everyone on the project runs v0.3.0 or later
  first: older versions ignore this setting.
- **`retrieval.model`** and **`judge.model`**: replace the models that rank
  results and double-check close calls, as
  `"retrieval": { "model": "vendor/model" }`. The defaults are pinned and
  tested. Use these only if a default is retired before an update arrives;
  results are then marked `"unrated"`.
- **`search.autoEmbedCapUsd`**: the most one search may spend on notes edited
  since the last `prepare`. `0` turns it off.

Your key is saved in `~/.config/iglo.memory/`, outside the repository.
`OPENROUTER_API_KEY` overrides it, for CI.
[All settings](docs/how-it-works.md#configuration).

## Is it a good fit?

It is, if your agents keep relearning what earlier sessions already found
out, and you want them to keep that knowledge in Git, next to the code.

It is fast for the projects it is built for: up to about 500 notes (about
3,000 passages), the index loads in under a second. Larger collections work,
but each search takes longer to start.

Look elsewhere if the notes must never leave your machine, if exact text
matches are all you need (`grep` does that offline), or if you want memory
captured in the background without the agent deciding, a user interface, or
one memory across many repositories.

## Privacy

Everything goes through [OpenRouter](https://openrouter.ai) to the company
that runs each model; their data policies apply. Only notes in the indexed
folders are ever sent. `.agent/inbox/` holds the agent's unconfirmed notes
and is never indexed.
`init`, `get`, `status` and `gc` make no network calls. Search does not filter
secrets: a password in a note is sent and returned like any other text.
[What each provider receives](docs/how-it-works.md#what-providers-receive).

## Learn more

- [How it works](docs/how-it-works.md): indexing, search, every output field
  and limit.
- [Troubleshooting](docs/troubleshooting.md): every error code and what to do.
- [Installing and upgrading](docs/installing.md): pinned versions, manual
  downloads, upgrading from v0.1.x.
- [Design decisions](docs/decisions.md): why it works this way.
- [Contributing](CONTRIBUTING.md) and [releasing](docs/releasing.md).

## License

[MIT](LICENSE). iglo.memory is modeled on [QMD](https://github.com/tobi/qmd);
[NOTICE](NOTICE) keeps its copyright notice, and
[prior art](docs/decisions.md#provenance-and-prior-art) explains how the two
differ.
