---
name: iglo-memory
description: Search and write this repository's project memory with the iglo.memory CLI. Use before answering questions about how the project works or why it was built this way, when you learn something worth keeping, and after adding or changing notes in the indexed folders (.agent/knowledge and .agent/decisions unless .agent/memory.json lists other sources).
---

# iglo.memory

`iglo.memory` searches the Markdown notes of the current Git worktree, or,
outside Git, of the nearest folder up that holds `.agent/memory.json` (a plain
notes folder works too). Every command prints one JSON object on stdout and
exits 0 on success, 1 on error. Progress and prompts go to stderr; ignore them.

You write and read this memory. Nobody else writes notes and nothing records
the conversation for you: what you do not save is lost after the session. You
decide what to save and when to search. The person installed the tool, ran
`init` with a key, and may review your notes in a pull request.

## Writing notes

Save a note when you learn something a later session would otherwise have to
rediscover: a convention, how a part works, a pitfall, a decision and its
reason. One topic per Markdown file, with a heading that names it. Write plain
facts, not a log of the session. Update or delete a note that turns out to be
wrong. Never save secrets: notes are sent to model providers.

## Folders

- `.agent/knowledge/`: verified, canonical facts about the project. Indexed.
- `.agent/decisions/`: decisions and their reasons. Indexed.
- When `.agent/memory.json` has `sources` (for example `["docs", "adr"]`),
  those folders are indexed instead of the two above. Write notes where
  `sources` points; `--path` prefixes and `source` fields use those paths.
- `.agent/inbox/`: unverified notes. Never indexed. Write a note here when you
  are not sure it is true. Once it is confirmed, move it to `knowledge/` or
  `decisions/` and run `prepare`.
- `.agent/memory-vectors/`: one vector file per passage, written by
  `prepare`. Commit it with the notes; never edit it by hand.
- `.agent/memory.json`: configuration (`sources`, models). Do not edit it
  unless asked.

## Commands

- `iglo.memory init --no-credentials`: once per repository, without a
  terminal. Creates the folders, config and (in Git) the `.gitattributes`
  line; never asks for a key. Outside Git it sets up the current folder. (`iglo.memory init` without the flag also sets up a key,
  interactively; leave that to the person.) Search and `prepare` need a key:
  `OPENROUTER_API_KEY` or a saved one.
- `iglo.memory prepare`: after you add, change or remove notes in the indexed
  folders. Embeds only what changed and writes it to
  `.agent/memory-vectors/`; commit that folder with the notes. Check
  `skippedDocuments` (notes it could not index). `migratedFromV4` > 0 means
  it moved an old v0.1 index: commit `.agent/memory-vectors` and
  `.gitattributes`.
- `iglo.memory search "<question>"`: before answering a question about the
  project. Put `--` before a question that starts with `-`. Search everything
  by default. Two options narrow it:
  - `--path <prefix>` searches only files under a repository-relative path.
    Use `--path .agent/decisions` when you need what was decided and why
    (which option was chosen, whether something was ruled out, a list of
    decisions on a topic) and other notes crowd the results. Repeat `--path`
    for several folders or files. A scoped `found: false` only means that
    scope does not answer: search again without `--path` before you say the
    notes do not answer. `PATH_NOT_FOUND`: nothing indexed is under a
    prefix, even if the others match; `paths` names it (check the spelling;
    it is case-sensitive).
  - `-n <k>` (1 to 8) returns only the first `k` results, when you need the
    best one or few. It changes nothing else.
- `iglo.memory get <passageId> [<passageId>...]`: the whole passage behind
  search results, read from the note as it is now. Use it when a `snippet` is
  cut off (`…`) or you need the rest of the passage. No key, no network. A
  passage edited or deleted since the search is `PASSAGE_NOT_FOUND`: search
  again.
- `iglo.memory status`: what is indexed. Like `search` and `get`, it only
  reads and runs fine alongside a `prepare` (no `INDEX_BUSY`). `stale: true` means some notes have
  no committed vector (`index.unembedded`): run `prepare` and commit.
  `credentials.source` says whether a key is available (`missing` or
  `invalid` means provider calls will fail).
- `iglo.memory gc`: deletes vector files no note uses (`prepare` already
  does it). `--all-profiles` also deletes those of other models.

## Reading a search

- `found: true`: read `results`. Each has `source` (file), `heading`,
  `startLine`–`endLine`, a `passageId` and a `snippet` of at most 400
  characters. When the snippet is cut off (`…`), run `iglo.memory get
  <passageId>` (several IDs at once work) for the full `text`.
  `score` is the rank (1, 0.5, 0.33…), not a probability.
- `metadata` (present only when the note has YAML frontmatter): its flat keys,
  such as `status`, `date` or `tags`; `get` returns it too. Check it before
  citing a passage. If `status` (or a similar field) says `superseded`,
  `deprecated`, `rejected`, `draft` or the like, do not present the passage as
  current: say what it is, and search for what replaced it. Search never hides
  or reorders a passage because of its metadata.
- `confidence`: `high` means the best passage clearly answers. `low` means it
  only just passed, or a model judged it to answer: read the passages before
  relying on them. `unrated` means no calibrated check ran (another embedding
  model, a `retrieval.model` or `judge.model` set in `.agent/memory.json`,
  some notes without vectors, or a degraded search): treat the results as
  candidates.
- `found: false`, `reason: "no_relevant_passages"`: the notes do not answer
  the question. Say so; do not guess from near misses. `reason:
  "empty_index"`: there are no notes yet.
- `judge.status`: `answered` means a model confirmed a passage answers (and
  `confidence` is `low`, or `unrated` with a custom `judge.model`);
  `not_answered` means it found none; `failed` means it could not run, so
  search abstained (see `degraded`).
- `degraded` (present only when a stage failed): always check it. Each entry
  has `stage`, `effect` and the error fields below, including `action` (and
  `keySource` for a rejected key). `effect: "unreranked"`: the reranker had a
  temporary failure, so the results are unchecked candidates with
  `confidence: "unrated"`; retry after `retryAfterSeconds` for a full result.
  `effect: "abstained"`: the judge failed, so an answer may have been missed;
  follow `action`, or retry when `retryable` is true. Rerank failures a retry
  cannot fix are errors, not `degraded`.
- `paths` (present only with `--path`): the scope searched.
- `stale: true`: some notes changed since the last `prepare`. Search still
  covered them (embedding them on the fly, or by words only: then
  `index.unembedded` > 0 and `confidence` is `unrated`). Run `prepare` and
  commit `.agent/memory-vectors` when you are done editing notes.
- `index.invalid` lists damaged vector files search ignored; `gc` (or
  `prepare`) deletes them.

## Errors

An error is `{"error":{"code","message","action","retryable","retryAfterSeconds"?,…}}`
with exit status 1. Branch on `code`; follow `action`. If `retryable` is true,
wait `retryAfterSeconds` and run the same command again, at most a few
times. If it is false, retrying will fail the same way: take the action or
tell the person. Never print or ask for the key in chat.

- Wait and retry: `RATE_LIMITED`, `PROVIDER_UNAVAILABLE`, `PROVIDER_TIMEOUT`,
  `NETWORK_UNAVAILABLE`, `SEARCH_TIMEOUT`, `INDEX_BUSY` (only `prepare` and
  `gc`: another one is running), and
  `EMBEDDING_FAILED`, `RERANK_FAILED`, `EXPANSION_FAILED` or `JUDGE_FAILED`
  when `retryable` is true (an invalid reply).
- Follow `action`, then `iglo.memory prepare`, then retry: `INDEX_INVALID`
  (`files` names the vector store paths at fault).
- Needs the person: `API_KEY_MISSING`, `API_KEY_REJECTED` (`keySource` says
  which key), `CREDENTIALS_INVALID`, `CREDENTIALS_SAVE_FAILED`,
  `SETUP_REQUIRES_TTY`, `SETUP_CANCELLED`, `CREDITS_EXHAUSTED`, `TLS_FAILED`,
  `MODEL_UNAVAILABLE`, `COST_CAP_EXCEEDED`, `SETTING_INVALID`,
  `INDEX_WRITE_FAILED`.
- Search again: `PASSAGE_NOT_FOUND` (the passage changed or was deleted, or
  the ID is not one search returned); use the new `passageId`.
- Fix the input or the notes: `QUERY_TOO_LARGE` (shorter question),
  `SOURCE_INVALID` (a symlink, unreadable or non-UTF-8 note or file name: `files` lists
  each path with its `reason`; fix those, then `prepare`), `SOURCE_MISSING`
  (`prepare` or `gc`: a notes folder that had notes is gone, named in
  `paths`; nothing was deleted), `CONFIG_INVALID` (run `init`, or fix
  `.agent/memory.json`, such as an invalid `sources` list),
  `REPOSITORY_INVALID` (run inside the worktree, or outside Git inside a
  folder set up with `init`), `ARGUMENT_INVALID` (also a
  `--path` that is absolute or has `..`, or `-n` outside 1 to 8),
  `PATH_NOT_FOUND` (no indexed note under a `--path` prefix, listed in
  `paths`: fix it, or search without `--path`).
- `INTERNAL_ERROR`: retry once, then report it.

The full table, with every `reason`, is in
[how it works](../../how-it-works.md#errors).
