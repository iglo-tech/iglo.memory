import { AppError } from '@/src/errors';

export type Command =
  | { name: 'init'; resetCredentials: boolean }
  | { name: 'prepare' | 'status' | 'gc' | 'version' | 'help' }
  | { name: 'search'; query: string }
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
    { command: 'iglo.memory prepare', description: 'Index the Markdown notes.' },
    { command: 'iglo.memory search "<query>"', description: 'Search the prepared index.' },
    {
      command: 'iglo.memory search -- "<query>"',
      description: 'Search for a query that starts with -.',
    },
    {
      command: 'iglo.memory get <passageId> [<passageId>...]',
      description: 'Print the full stored text of passages that search returned.',
    },
    { command: 'iglo.memory status', description: 'Describe the prepared index.' },
    { command: 'iglo.memory gc', description: 'Delete unused index files.' },
    { command: 'iglo.memory --version', description: 'Print the installed version.' },
    { command: 'iglo.memory --help', description: 'Print this usage.' },
  ],
  output:
    'Every command prints one JSON object to stdout. Errors print {"error":{"code":"…","message":"…"}} and exit with status 1.',
};

function searchQuery(args: readonly string[]): string | undefined {
  // `--` ends option parsing, so a query may start with `-`.
  const [first, second] = args;
  if (args.length === 1 && first !== undefined && !first.startsWith('-')) return first;
  if (args.length === 2 && first === '--') return second;
  return undefined;
}

export function parseArguments(args: readonly string[]): Command {
  const [name, value] = args;
  if (args.length === 1 && (name === '--help' || name === '-h' || name === 'help'))
    return { name: 'help' };
  if (name === '--version' && args.length === 1) return { name: 'version' };
  if (
    name === 'init' &&
    (args.length === 1 || (args.length === 2 && value === '--reset-credentials'))
  ) {
    return { name, resetCredentials: args.length === 2 };
  }
  if ((name === 'prepare' || name === 'status' || name === 'gc') && args.length === 1) {
    return { name };
  }
  if (name === 'search') {
    const query = searchQuery(args.slice(1));
    if (query?.trim()) return { name, query };
  }
  // IDs are never options; one that starts with - is rejected, not looked up.
  if (name === 'get' && args.length > 1 && args.slice(1).every((id) => !id.startsWith('-')))
    return { name, passageIds: args.slice(1) };
  throw new AppError('ARGUMENT_INVALID');
}
