import { AppError } from '@/src/errors';

/** `search`'s optional scope and result count (docs/how-it-works.md, "Search"). */
export type SearchOptions = {
  /** Normalized repository-relative path prefixes; a source matches any one. */
  paths?: string[];
  /** How many results to return, 1 to 8; the default is 8. */
  limit?: number;
};
export type Command =
  | { name: 'init'; resetCredentials: boolean; credentials: boolean }
  | { name: 'gc'; allProfiles: boolean }
  | { name: 'prepare' | 'status' | 'version' | 'help' }
  | ({ name: 'search'; query: string } & SearchOptions)
  | { name: 'get'; passageIds: string[] };

// Usage stays JSON on stdout, like every other command (PRD §11).
export const usage = {
  usage: 'iglo.memory <command>',
  commands: [
    { command: 'iglo.memory init', description: 'Create .agent/ and set up an OpenRouter key.' },
    {
      command: 'iglo.memory init --reset-credentials',
      description: 'Replace the saved OpenRouter key.',
    },
    {
      command: 'iglo.memory init --no-credentials',
      description: 'Create .agent/ without asking for a key (non-interactive).',
    },
    {
      command: 'iglo.memory prepare',
      description: 'Embed new or changed notes into .agent/memory-vectors (commit it).',
    },
    { command: 'iglo.memory search "<query>"', description: 'Search the notes.' },
    {
      command: 'iglo.memory search -- "<query>"',
      description: 'Search for a query that starts with -.',
    },
    {
      command: 'iglo.memory search --path <prefix> "<query>"',
      description:
        'Search only files under a repository-relative path, such as .agent/decisions. Repeat --path to search several.',
    },
    {
      command: 'iglo.memory search -n <k> "<query>"',
      description: 'Return at most k results (1 to 8, default 8). --limit <k> is the same.',
    },
    {
      command: 'iglo.memory get <passageId> [<passageId>...]',
      description: 'Print the full stored text of passages that search returned.',
    },
    {
      command: 'iglo.memory status',
      description: 'Describe the index and what prepare would add.',
    },
    { command: 'iglo.memory gc', description: 'Delete vector files the notes no longer use.' },
    {
      command: 'iglo.memory gc --all-profiles',
      description: 'Also delete the vectors of other embedding models or settings.',
    },
    { command: 'iglo.memory --version', description: 'Print the installed version.' },
    { command: 'iglo.memory --help', description: 'Print this usage.' },
  ],
  output:
    'Every command prints one JSON object to stdout. Errors print {"error":{"code":"…","message":"…"}} and exit with status 1.',
};

/** The most results a search returns, and the default of `-n`. */
export const MAX_RESULTS = 8;

/**
 * A `--path` value as a prefix of indexed sources: repository-relative, `/`
 * separated, without empty or `.` segments and without a trailing slash.
 * `undefined` for an absolute path, a `..` segment, a value that names the
 * whole repository, or one that looks like an option.
 */
export function normalizePathPrefix(value: string): string | undefined {
  if (!value || value.startsWith('-') || value.startsWith('/')) return undefined;
  const segments = value.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (!segments.length || segments.includes('..')) return undefined;
  return segments.join('/');
}

/**
 * `search [--path <prefix>]... [-n|--limit <k>] [--] "<query>"`. Options may
 * come before or after the query; `--` ends them, and exactly one query
 * follows it. An option also takes its value after `=` (`--limit=3`, `-n=3`).
 */
function parseSearch(args: readonly string[]): Command | undefined {
  const paths: string[] = [];
  let limit: number | undefined;
  let query: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') {
      if (query !== undefined || i !== args.length - 2) return undefined;
      query = args[i + 1];
      break;
    }
    const equals = arg.startsWith('--') || arg.startsWith('-n=') ? arg.indexOf('=') : -1;
    const option = equals < 0 ? arg : arg.slice(0, equals);
    if (option === '--path' || option === '-n' || option === '--limit') {
      const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
      if (value === undefined) return undefined;
      if (option === '--path') {
        const prefix = normalizePathPrefix(value);
        if (prefix === undefined) return undefined;
        if (!paths.includes(prefix)) paths.push(prefix);
      } else {
        if (limit !== undefined || !/^[1-9][0-9]*$/.test(value)) return undefined;
        limit = Number(value);
        if (limit > MAX_RESULTS) return undefined;
      }
      continue;
    }
    if (arg.startsWith('-') || query !== undefined) return undefined;
    query = arg;
  }
  if (!query?.trim()) return undefined;
  return {
    name: 'search',
    query,
    ...(paths.length ? { paths } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function parseArguments(args: readonly string[]): Command {
  const [name, value] = args;
  if (args.length === 1 && (name === '--help' || name === '-h' || name === 'help'))
    return { name: 'help' };
  if (name === '--version' && args.length === 1) return { name: 'version' };
  if (
    name === 'init' &&
    (args.length === 1 ||
      (args.length === 2 && (value === '--reset-credentials' || value === '--no-credentials')))
  ) {
    return {
      name,
      resetCredentials: value === '--reset-credentials',
      credentials: value !== '--no-credentials',
    };
  }
  if (name === 'gc' && (args.length === 1 || (args.length === 2 && value === '--all-profiles')))
    return { name, allProfiles: args.length === 2 };
  if ((name === 'prepare' || name === 'status') && args.length === 1) {
    return { name };
  }
  if (name === 'search') {
    const command = parseSearch(args.slice(1));
    if (command) return command;
  }
  // IDs are never options; one that starts with - is rejected, not looked up.
  if (name === 'get' && args.length > 1 && args.slice(1).every((id) => !id.startsWith('-')))
    return { name, passageIds: args.slice(1) };
  throw new AppError('ARGUMENT_INVALID');
}
