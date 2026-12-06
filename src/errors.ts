/** A provider call of `prepare` or `search`. */
export type Stage = 'embedding' | 'rerank' | 'expansion' | 'judge';

/**
 * Structured details. Only fixed values, counts, settings and, for
 * SOURCE_INVALID, SOURCE_MISSING and INDEX_INVALID, repository-relative paths (for
 * PATH_NOT_FOUND, the normalized prefixes the caller gave): never exception text,
 * absolute paths, provider bodies, note text or keys.
 */
export type ErrorDetails = {
  stage?: Stage;
  /** A finer cause within the code, from a fixed vocabulary (docs/how-it-works.md, "Errors"). */
  reason?: string;
  /** How long to wait before retrying: the provider's Retry-After when it sent one. */
  retryAfterSeconds?: number;
  /** The model a provider rejected or could not serve (a setting, not a secret). */
  model?: string;
  /** Where the rejected key came from. */
  keySource?: 'environment' | 'saved' | 'legacy';
  /** Which credentials file failed its checks. */
  location?: 'current' | 'legacy';
  /** COST_CAP_EXCEEDED: what the run would have sent. */
  estimatedUsd?: number;
  capUsd?: number;
  inputs?: number;
  tokens?: number;
  /** EMBEDDING_FAILED with reason provider_rejected: documents whose passages were refused. */
  sources?: string[];
  /** PASSAGE_NOT_FOUND with reason unknown_id: the well-formed IDs the notes lack. */
  passageIds?: string[];
  /**
   * PATH_NOT_FOUND: the normalized search --path prefixes no indexed passage
   * lies under. SOURCE_MISSING: the configured source folders that are missing.
   */
  paths?: string[];
  /**
   * SOURCE_INVALID: the offending paths, relative to the repository root, in walk
   * order, each with a reason from a fixed vocabulary; at most 20. INDEX_INVALID:
   * the vector store paths at fault (a folder that is not one, or the two
   * vector files whose lengths differ).
   */
  files?: { path: string; reason: string }[];
  /** SOURCE_INVALID: how many paths offend, listed or not. */
  fileCount?: number;
};

type Spec = {
  /** One line: what happened. */
  message: string;
  /** The concrete next step. */
  action: string | ((details: ErrorDetails) => string);
  /** Whether running the same command again, with nothing else changed, may succeed. */
  retryable: boolean | ((details: ErrorDetails) => boolean);
  /** Suggested wait for a retryable error when the provider gave none. */
  waitSeconds?: number;
};

const KEYS_URL = 'https://openrouter.ai/settings/keys';
const keyAction = (details: ErrorDetails) =>
  (details.reason === 'forbidden'
    ? `Check at ${KEYS_URL} that the key is enabled and within its limit. `
    : '') +
  (details.keySource === 'environment'
    ? `OPENROUTER_API_KEY is set and overrides the saved key: set it to a valid key or unset it. Create keys at ${KEYS_URL}.`
    : `Run iglo.memory init --reset-credentials in a terminal to save a valid key, or set OPENROUTER_API_KEY. Create keys at ${KEYS_URL}.`);
const modelAction = (details: ErrorDetails) =>
  details.stage === 'embedding'
    ? 'Check embedding.model in .agent/memory.json (default qwen/qwen3-embedding-8b). If the model was retired, choose another, then run iglo.memory prepare (it re-embeds every passage).'
    : details.stage === 'rerank' || details.stage === 'judge'
      ? `Update iglo.memory to the latest release. If the model was retired, set ${details.stage === 'rerank' ? 'retrieval.model' : 'judge.model'} in .agent/memory.json to a model OpenRouter lists (see docs/model-replacement.md); remove it to use the pinned default again.`
      : `The ${details.stage ?? 'provider'} model is pinned by iglo.memory. Update iglo.memory to the latest release; if that does not help, report it at https://github.com/iglo-tech/iglo.memory/issues.`;

/** What to do about each SOURCE_INVALID reason; a path is never part of the text. */
const SOURCE_FIXES: Record<string, string> = {
  symlink:
    'Replace each symlink with the file or folder it points to, or move it out of the source folders (sources in .agent/memory.json, default .agent/knowledge and .agent/decisions; symlinks are not allowed).',
  not_directory:
    'Make .agent and each source folder (sources in .agent/memory.json, default .agent/knowledge and .agent/decisions) real folders: move a file of that name away, then run iglo.memory init.',
  not_regular_file: 'Replace each listed path with a regular Markdown file, or remove it.',
  unreadable:
    'Make each listed path readable by the current user (chmod u+r for a file, u+rx for a folder).',
  invalid_filename:
    'Rename each listed file or folder to a valid UTF-8 name (the listed path shows each invalid byte as U+FFFD).',
  invalid_utf8: 'Re-save each listed file as UTF-8.',
  unprocessable:
    'Move the listed file out of the indexed folders to index the rest, and report it at https://github.com/iglo-tech/iglo.memory/issues.',
};
function sourceAction(details: ErrorDetails): string {
  const reasons = [...new Set((details.files ?? []).map((file) => file.reason))];
  const fixes = reasons.map((reason) => SOURCE_FIXES[reason]).filter(Boolean);
  return fixes.length
    ? `${fixes.join(' ')} Then run iglo.memory prepare.`
    : 'Look in the source folders (sources in .agent/memory.json, default .agent/knowledge and .agent/decisions) for symlinks (not allowed), unreadable files or files that are not UTF-8, then run iglo.memory prepare.';
}

/** A provider glitch: a reply that failed validation. Other stage failures are permanent. */
const invalidReply = (details: ErrorDetails) => details.reason === 'invalid_response';
function stageFailure(name: string): Spec {
  return {
    message: `The ${name} request failed: the provider refused it or sent an invalid reply.`,
    action: (details) =>
      invalidReply(details)
        ? 'Retry. If it repeats, check https://status.openrouter.ai.'
        : 'Update iglo.memory to the latest release; if that does not help, report it at https://github.com/iglo-tech/iglo.memory/issues.',
    retryable: invalidReply,
    waitSeconds: 5,
  };
}

const specs = {
  ARGUMENT_INVALID: {
    message: 'The command line is invalid.',
    action:
      'Use iglo.memory init [--reset-credentials | --no-credentials], prepare, search [--path <prefix>]... [-n <1-8>] [--] "<query>", get <passageId>..., status, gc [--all-profiles], --version, or --help. A --path prefix is relative to the repository root, with no .. segment.',
    retryable: false,
  },
  REPOSITORY_INVALID: {
    message:
      'The current directory is not inside a valid Git worktree, nor inside a folder with .agent/memory.json.',
    action:
      'Run iglo.memory from inside the Git worktree or the notes folder you want (run iglo.memory init there first). A bare Git repository has no notes.',
    retryable: false,
  },
  CONFIG_INVALID: {
    message: 'Invalid or missing .agent/memory.json configuration.',
    action: 'Run iglo.memory init, or repair .agent/memory.json.',
    retryable: false,
  },
  API_KEY_MISSING: {
    message: 'No OpenRouter API key is available.',
    action: `Run iglo.memory init in a terminal to save a key, or set OPENROUTER_API_KEY. Create keys at ${KEYS_URL}.`,
    retryable: false,
  },
  CREDENTIALS_INVALID: {
    message: 'Saved credentials or their folder are invalid or have unsafe permissions.',
    action: (details) =>
      details.location === 'legacy'
        ? 'Run iglo.memory init --reset-credentials in a terminal to save the key to ~/.config/iglo.memory (it never reads the legacy file), or fix the legacy one: chmod 700 ~/.config/iglo.mem && chmod 600 ~/.config/iglo.mem/credentials.json. OPENROUTER_API_KEY also works.'
        : 'Fix permissions: chmod 700 ~/.config/iglo.memory && chmod 600 ~/.config/iglo.memory/credentials.json. If the file is damaged or empty (an interrupted init), delete ~/.config/iglo.memory/credentials.json and run iglo.memory init again; a legacy key is copied again. OPENROUTER_API_KEY also works.',
    retryable: false,
  },
  CREDENTIALS_SAVE_FAILED: {
    message: 'Could not save credentials.',
    action:
      'Check free disk space and the permissions of ~/.config/iglo.memory, then run iglo.memory init again.',
    retryable: false,
  },
  SETUP_REQUIRES_TTY: {
    message: 'Credential reset needs an interactive terminal.',
    action: 'Run iglo.memory init --reset-credentials in a terminal, or set OPENROUTER_API_KEY.',
    retryable: false,
  },
  SETUP_CANCELLED: {
    message: 'Credential setup was cancelled; the previous saved credentials were kept.',
    action: 'Run iglo.memory init again when ready.',
    retryable: false,
  },
  INDEX_INVALID: {
    message:
      'The index is unusable: a folder of the committed vector store (.agent/memory-vectors) is not a real folder, two of its vector files of one profile differ in length, or a lock or index structure is inconsistent.',
    action: (details) =>
      details.reason === 'dimension_mismatch'
        ? 'Delete the listed vector file that does not belong (or the whole profile folder to re-embed), then run iglo.memory prepare.'
        : details.reason === 'not_directory'
          ? 'Replace the listed path with a real folder (a symlink is not allowed), or delete it, then run iglo.memory prepare.'
          : 'Run iglo.memory prepare. If it repeats, report it at https://github.com/iglo-tech/iglo.memory/issues.',
    retryable: false,
  },
  INDEX_WRITE_FAILED: {
    message: 'Could not write the vector store; vectors already written are kept.',
    action:
      'Check permissions and free disk space of .agent/memory-vectors, then run iglo.memory prepare.',
    retryable: false,
  },
  INDEX_BUSY: {
    message: 'The index is busy: another iglo.memory process holds its lock.',
    action:
      'Retry when it finishes; a long prepare can hold the lock for minutes. A lock is released when its process exits, so a crashed process never leaves it held.',
    retryable: true,
    waitSeconds: 5,
  },
  SOURCE_INVALID: {
    message: 'Could not read the configured Markdown sources.',
    action: sourceAction,
    retryable: false,
  },
  SOURCE_MISSING: {
    message:
      'A source folder that held notes when the vectors were prepared is missing; nothing was deleted.',
    action:
      'Restore the source folders listed in paths. If their notes were removed on purpose, create the folder again (iglo.memory init does it for configured sources), then run prepare.',
    retryable: false,
  },
  PASSAGE_NOT_FOUND: {
    message: 'No passage with that ID is in the notes.',
    action: (details) =>
      details.reason === 'malformed_id'
        ? 'Pass each passageId exactly as search returned it (sha256: and 64 hex digits).'
        : 'Run iglo.memory search again and use a passageId from its results: IDs change when a note is edited, and vanish when it is deleted.',
    retryable: false,
  },
  PATH_NOT_FOUND: {
    message: 'No indexed passage is under a search --path prefix; paths lists each such prefix.',
    action:
      'Give a prefix relative to the repository root, such as .agent/decisions or .agent/knowledge/auth.md (case matters), or search without --path.',
    retryable: false,
  },
  QUERY_TOO_LARGE: {
    message: 'The question is empty or exceeds the supported request budget.',
    action: 'Ask a shorter, non-empty question.',
    retryable: false,
  },
  NETWORK_UNAVAILABLE: {
    message: 'OpenRouter could not be reached (DNS, connection or no network).',
    action:
      'Check the internet connection, DNS and any proxy (HTTPS_PROXY) for openrouter.ai, then retry.',
    retryable: true,
    waitSeconds: 30,
  },
  TLS_FAILED: {
    message: 'The secure connection to OpenRouter failed certificate checks.',
    action:
      'Check the system clock and CA certificates. Behind an HTTPS-inspecting proxy, set NODE_EXTRA_CA_CERTS to its CA file. Then retry.',
    retryable: false,
  },
  API_KEY_REJECTED: {
    message: 'OpenRouter rejected the API key (missing, invalid, disabled or not permitted).',
    action: keyAction,
    retryable: false,
  },
  CREDITS_EXHAUSTED: {
    message: 'OpenRouter refused the request: the account or this key is out of credits.',
    action:
      'Add credits at https://openrouter.ai/settings/credits, or raise the key limit at https://openrouter.ai/settings/keys, then retry.',
    retryable: false,
  },
  RATE_LIMITED: {
    message: 'OpenRouter rate-limited the request.',
    action: (details) =>
      `Wait ${details.retryAfterSeconds ?? 10} s, then retry. If it repeats, run fewer commands at once.`,
    retryable: true,
    waitSeconds: 10,
  },
  PROVIDER_UNAVAILABLE: {
    message: 'OpenRouter or the model provider failed (HTTP 5xx or no provider available).',
    action: (details) =>
      `Retry in ${details.retryAfterSeconds ?? 30} s. If it persists, check https://status.openrouter.ai.`,
    retryable: true,
    waitSeconds: 30,
  },
  PROVIDER_TIMEOUT: {
    message: 'The provider did not answer in time.',
    action: (details) =>
      `Retry in ${details.retryAfterSeconds ?? 5} s. If it persists, check the network and https://status.openrouter.ai.`,
    retryable: true,
    waitSeconds: 5,
  },
  MODEL_UNAVAILABLE: {
    message: 'The provider does not serve the requested model (unknown, retired or unavailable).',
    action: modelAction,
    retryable: false,
  },
  EMBEDDING_FAILED: {
    message: 'The embedding request failed: the provider refused it or sent an invalid reply.',
    action: (details) =>
      details.reason === 'provider_rejected'
        ? 'The provider refused these documents and accepted nothing else. Check embedding.model in .agent/memory.json and the listed sources, then run iglo.memory prepare.'
        : details.reason === 'invalid_response'
          ? 'Retry. If it repeats, check https://status.openrouter.ai.'
          : 'Check embedding.model in .agent/memory.json and https://status.openrouter.ai.',
    retryable: invalidReply,
    waitSeconds: 5,
  },
  EXPANSION_FAILED: stageFailure('query expansion'),
  RERANK_FAILED: stageFailure('reranking'),
  JUDGE_FAILED: stageFailure('answer judge'),
  SEARCH_TIMEOUT: {
    message: 'Search exceeded its total deadline of 30 seconds.',
    action: 'Retry. If it repeats, check the network and https://status.openrouter.ai.',
    retryable: true,
    waitSeconds: 1,
  },
  COST_CAP_EXCEEDED: {
    message:
      'The estimated cost of embedding the uncached passages exceeds the prepare spending cap; nothing was sent.',
    action:
      'Raise IGLO_MEMORY_PREPARE_MAX_USD (see estimatedUsd), or prepare fewer changes at a time.',
    retryable: false,
  },
  SETTING_INVALID: {
    message: 'An iglo.memory environment setting is invalid.',
    action:
      'IGLO_MEMORY_CACHE must be on or off, IGLO_MEMORY_CACHE_DIR an absolute path, and IGLO_MEMORY_PREPARE_MAX_USD and IGLO_MEMORY_AUTO_EMBED_CAP_USD non-negative numbers.',
    retryable: false,
  },
  INTERNAL_ERROR: {
    message: 'The operation failed unexpectedly.',
    action:
      'Retry once. If it repeats, report it at https://github.com/iglo-tech/iglo.memory/issues.',
    retryable: false,
  },
} satisfies Record<string, Spec>;

export type ErrorCode = keyof typeof specs;
export const ERROR_CODES = Object.keys(specs) as ErrorCode[];

export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly details?: ErrorDetails,
    /** Provider HTTP status, kept internal: it decides whether an input was rejected. */
    readonly status?: number,
  ) {
    const { message, action } = describe(code, details ?? {});
    super(`${message} ${action}`);
    this.name = 'AppError';
  }
}

function describe(code: ErrorCode, details: ErrorDetails) {
  const spec: Spec = specs[code];
  const action = typeof spec.action === 'function' ? spec.action(details) : spec.action;
  const retryable = typeof spec.retryable === 'function' ? spec.retryable(details) : spec.retryable;
  const { retryAfterSeconds, ...rest } = details;
  return {
    code,
    message: spec.message,
    action,
    retryable,
    ...(retryable ? { retryAfterSeconds: retryAfterSeconds ?? spec.waitSeconds } : {}),
    ...rest,
  };
}

/**
 * The agent-facing description of an error: stable `code`, one-line
 * `message`, the `action` to take, whether a plain retry may help and, when it
 * may, after how many seconds. Never serialize an arbitrary exception: it may
 * contain paths, input or secrets. The one exception to "no paths":
 * SOURCE_INVALID names the offending notes and INDEX_INVALID the vector
 * store paths at fault by repository-relative path, each with a fixed reason,
 * and PATH_NOT_FOUND echoes the caller's normalized prefixes. Never an absolute path, exception text or file content.
 */
export function describeError(error: unknown) {
  return error instanceof AppError
    ? describe(error.code, error.details ?? {})
    : describe('INTERNAL_ERROR', {});
}

export function errorResponse(error: unknown) {
  return { error: describeError(error) };
}
