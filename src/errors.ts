const messages = {
  ARGUMENT_INVALID:
    'Use iglo.memory init [--reset-credentials], prepare, search [--] "<query>", status, gc, --version, or --help.',
  REPOSITORY_INVALID: 'Run iglo.memory inside a valid Git worktree.',
  CONFIG_INVALID:
    'Invalid or missing .agent/memory.json. Run iglo.memory init or repair the configuration.',
  API_KEY_MISSING:
    'No API key is available. Run iglo.memory init interactively or supply OPENROUTER_API_KEY.',
  CREDENTIALS_INVALID:
    'Saved credentials or their location are invalid. Repair ~/.config/iglo.memory/credentials.json and owner-only permissions, or use OPENROUTER_API_KEY. If the new file is absent, legacy ~/.config/iglo.mem is checked: repair or remove it, or run iglo.memory init --reset-credentials to save a key to the new location.',
  CREDENTIALS_SAVE_FAILED:
    'Could not save credentials. Check the user credentials directory and try init again.',
  SETUP_REQUIRES_TTY:
    'Credential reset requires an interactive terminal. Run iglo.memory init --reset-credentials interactively.',
  SETUP_CANCELLED: 'Credential setup was cancelled. Previous saved credentials were preserved.',
  INDEX_NOT_READY: 'No prepared index found. Run iglo.memory prepare in this worktree.',
  INDEX_INVALID: 'The prepared index is invalid or incomplete. Run iglo.memory prepare.',
  INDEX_INCOMPATIBLE:
    'The prepared index is incompatible: it uses other settings or an older index format. Run iglo.memory prepare to rebuild it; unchanged passages are not embedded again.',
  INDEX_WRITE_FAILED:
    'Could not update the index. Check repository permissions and run iglo.memory prepare.',
  SOURCE_INVALID:
    'Could not read the configured Markdown sources. Check their permissions and symlinks.',
  SOURCE_MISSING:
    'A source folder (.agent/knowledge or .agent/decisions) that holds indexed notes is missing. Restore the folder, or run iglo.memory init to recreate it if its notes were removed on purpose. The previous index was kept.',
  QUERY_TOO_LARGE:
    'The complete question exceeds the supported request budget. Use a shorter question.',
  EXPANSION_FAILED: 'The query expansion request failed. Check OpenRouter connectivity and retry.',
  JUDGE_FAILED:
    'The answer judge request failed. Search returned its result without it; check OpenRouter connectivity.',
  RERANK_FAILED:
    'The reranking request failed. Check the model, input limits and OpenRouter connectivity.',
  SEARCH_TIMEOUT: 'The search exceeded its total deadline. Retry the operation.',
  EMBEDDING_FAILED:
    'The embedding request failed. Check OPENROUTER_API_KEY or run iglo.memory init --reset-credentials; also check model, provider input limits and connectivity.',
  INDEX_BUSY: 'The index is busy. Retry after the other operation finishes.',
  COST_CAP_EXCEEDED:
    'The estimated cost of embedding the uncached passages exceeds the prepare spending cap. Nothing was sent. Raise IGLO_MEMORY_PREPARE_MAX_USD, or prepare fewer changes at a time.',
  SETTING_INVALID:
    'An iglo.memory environment setting is invalid. IGLO_MEMORY_CACHE must be on or off, IGLO_MEMORY_CACHE_DIR an absolute path, and IGLO_MEMORY_PREPARE_MAX_USD a non-negative number.',
  INTERNAL_ERROR: 'The operation failed.',
} as const;

export type ErrorCode = keyof typeof messages;

export type ErrorDetails =
  | {
      stage: 'embedding' | 'rerank' | 'expansion' | 'judge';
      reason: 'transport' | 'rate_limit' | 'provider' | 'invalid_response' | 'budget';
    }
  | { estimatedUsd: number; capUsd: number; inputs: number; tokens: number }
  /** The provider refused these documents' passages and accepted nothing else. */
  | { stage: 'embedding'; reason: 'provider_rejected'; sources: string[] };
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly details?: ErrorDetails,
    /** Provider HTTP status, kept internal: it decides whether an input was rejected. */
    readonly status?: number,
  ) {
    super(messages[code]);
    this.name = 'AppError';
  }
}

// Never serialize an arbitrary exception: it may contain paths, input or secrets.
export function errorResponse(error: unknown) {
  const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
  return {
    error: {
      code,
      message: messages[code],
      ...(error instanceof AppError ? error.details : undefined),
    },
  };
}
