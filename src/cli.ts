import { parseArguments, usage } from '@/src/arguments';
import { errorResponse } from '@/src/errors';
import { nameRejectedKey } from '@/src/credentials';
import { resolveRoot } from '@/src/repository';
import { initialize } from '@/src/init';
import { readConfig } from '@/src/config';
import { prepare, terminalProgress } from '@/src/prepare';
import { search, status, gc, checkSearchDeadline } from '@/src/search';
import { get } from '@/src/get';
import { cacheDirectory, PaidCache } from '@/src/paid-cache';
import { indexCacheDirectory } from '@/src/index-cache';
import { prepareCap } from '@/src/pricing';
import { version } from '@/package.json';
import { record, reportTimings, timed } from '@/src/timings';

const dispatchedAt = performance.now();
// Runtime start and module evaluation, up to here.
record('startup', 0, dispatchedAt);
let searchDeadline: number | undefined;
try {
  const command = parseArguments(process.argv.slice(2));
  if (command.name === 'search') searchDeadline = dispatchedAt + 30_000;
  let result: unknown;
  if (command.name === 'help') result = usage;
  else if (command.name === 'version') result = { version };
  else if (command.name === 'init') {
    const { root, git } = resolveRoot(process.cwd(), 'init');
    result = await initialize(root, command.resetCredentials, {
      credentials: command.credentials,
      git,
    });
  } else {
    const { root, git } = timed('worktree', () => resolveRoot(process.cwd(), 'use'));
    const config = timed('config', () => readConfig(root));
    switch (command.name) {
      case 'prepare':
        result = await prepare(
          root,
          config,
          undefined,
          undefined,
          terminalProgress(process.stderr),
          { cache: new PaidCache(cacheDirectory()), capUsd: prepareCap(), git },
        );
        break;
      case 'search':
        result = await search(root, config, command.query, undefined, undefined, {
          deadline: searchDeadline,
          cache: new PaidCache(timed('cache directory', () => cacheDirectory())),
          paths: command.paths,
          limit: command.limit,
          indexCache: indexCacheDirectory(),
        });
        break;
      case 'get':
        result = timed('get', () => get(root, config, command.passageIds));
        break;
      case 'status':
        result = await status(root, config, undefined, indexCacheDirectory());
        break;
      case 'gc':
        result = await gc(root, config, command.allProfiles);
        break;
    }
  }
  const output = JSON.stringify(result) + '\n';
  if (searchDeadline !== undefined) checkSearchDeadline(searchDeadline);
  timed('output', () => process.stdout.write(output));
  reportTimings();
} catch (error) {
  let failure = error;
  if (searchDeadline !== undefined) {
    try {
      checkSearchDeadline(searchDeadline);
    } catch (timeout) {
      failure = timeout;
    }
  }
  // A rejected key: say which one, so the fix goes to the right place.
  failure = nameRejectedKey(failure);
  process.stdout.write(JSON.stringify(errorResponse(failure)) + '\n');
  process.exitCode = 1;
  reportTimings();
}
