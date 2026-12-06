import { describe, expect, test } from 'bun:test';
import { parseArguments } from '@/src/arguments';
import { AppError, errorResponse } from '@/src/errors';

describe('command contract', () => {
  test('only the six commands and their explicit flags are accepted', () => {
    expect(parseArguments(['init'])).toEqual({
      name: 'init',
      resetCredentials: false,
      credentials: true,
    });
    expect(parseArguments(['init', '--reset-credentials'])).toEqual({
      name: 'init',
      resetCredentials: true,
      credentials: true,
    });
    expect(parseArguments(['init', '--no-credentials'])).toEqual({
      name: 'init',
      resetCredentials: false,
      credentials: false,
    });
    expect(parseArguments(['--version'])).toEqual({ name: 'version' });
    for (const name of ['prepare', 'status'] as const)
      expect(parseArguments([name])).toEqual({ name });
    expect(parseArguments(['gc'])).toEqual({ name: 'gc', allProfiles: false });
    expect(parseArguments(['gc', '--all-profiles'])).toEqual({ name: 'gc', allProfiles: true });
    expect(parseArguments(['search', '  auth tokens  '])).toEqual({
      name: 'search',
      query: '  auth tokens  ',
    });
    expect(parseArguments(['get', 'sha256:a', 'sha256:b'])).toEqual({
      name: 'get',
      passageIds: ['sha256:a', 'sha256:b'],
    });
  });
  test('help forms print usage; -- lets a query start with -', () => {
    for (const form of ['--help', '-h', 'help'])
      expect(parseArguments([form])).toEqual({ name: 'help' });
    expect(parseArguments(['search', '--', '-v flag meaning'])).toEqual({
      name: 'search',
      query: '-v flag meaning',
    });
    expect(parseArguments(['search', '--', '--'])).toEqual({ name: 'search', query: '--' });
    expect(parseArguments(['search', '--', 'plain'])).toEqual({ name: 'search', query: 'plain' });
  });
  test('search takes --path prefixes and a result count, before or after the query', () => {
    expect(parseArguments(['search', '--path', '.agent/decisions/', 'which database'])).toEqual({
      name: 'search',
      query: 'which database',
      paths: ['.agent/decisions'],
    });
    expect(
      parseArguments([
        'search',
        'which database',
        '--path=./.agent//knowledge/./auth.md',
        '--path',
        '.agent/decisions',
        '--path',
        '.agent/decisions/',
        '-n',
        '3',
      ]),
    ).toEqual({
      name: 'search',
      query: 'which database',
      paths: ['.agent/knowledge/auth.md', '.agent/decisions'],
      limit: 3,
    });
    expect(parseArguments(['search', '--limit=8', '--', '-v flag'])).toEqual({
      name: 'search',
      query: '-v flag',
      limit: 8,
    });
    expect(parseArguments(['search', '-n=3', 'q'])).toEqual({
      name: 'search',
      query: 'q',
      limit: 3,
    });
    expect(parseArguments(['search', '--limit', '1', 'q'])).toEqual({
      name: 'search',
      query: 'q',
      limit: 1,
    });
    // Without options the command is exactly as before.
    expect(Object.keys(parseArguments(['search', 'q']))).toEqual(['name', 'query']);
  });
  test('invalid arguments are rejected without reflecting them', () => {
    for (const args of [
      [],
      ['--help', 'extra'],
      ['-h', 'search'],
      ['help', 'search'],
      ['search', '--help'],
      ['search', '-h'],
      ['search', '--'],
      ['search', '--', '  '],
      ['search', '--', 'a', 'b'],
      ['search', '-v flag meaning'],
      ['search', '-x', '--', 'a'],
      ['prepare', '--'],
      ['--', 'search', 'a'],
      ['version'],
      ['--version', 'extra'],
      ['init', '--api-key', 'DUMMY_SECRET'],
      ['prepare', '--reset-credentials'],
      ['init', '--no-credentials', '--reset-credentials'],
      ['init', '--reset-credentials', '--no-credentials'],
      ['prepare', '--no-credentials'],
      ['gc', '--all-profiles', 'x'],
      ['gc', '--all'],
      ['status', '--all-profiles'],
      ['search'],
      ['search', '  '],
      ['search', '--api-key'],
      ['search', 'a', 'b'],
      ['get'],
      ['get', '--'],
      ['get', '--', 'sha256:a'],
      ['get', 'sha256:a', '--help'],
      ['DUMMY_SECRET'],
      ['search', '--path', 'q'],
      ['search', 'q', '--path'],
      ['search', '--path', '', 'q'],
      ['search', '--path=', 'q'],
      ['search', '--path', '.', 'q'],
      ['search', '--path', './', 'q'],
      ['search', '--path', '/', 'q'],
      ['search', '--path', '/etc/DUMMY_SECRET', 'q'],
      ['search', '--path', '../DUMMY_SECRET', 'q'],
      ['search', '--path', '.agent/../DUMMY_SECRET', 'q'],
      ['search', '--path', '.agent/..', 'q'],
      ['search', '--path', '-x', 'q'],
      ['search', '--path', '--', 'q'],
      ['search', '-n', 'q'],
      ['search', '-n', '0', 'q'],
      ['search', '-n', '9', 'q'],
      ['search', '-n', '10', 'q'],
      ['search', '-n', '03', 'q'],
      ['search', '-n', '-1', 'q'],
      ['search', '-n', '2.5', 'q'],
      ['search', '-n', ' 3', 'q'],
      ['search', '-n3', 'q'],
      ['search', '-n=', 'q'],
      ['search', '-n=9', 'q'],
      ['search', '-n=3', '--limit=2', 'q'],
      ['search', '--limit', 'all', 'q'],
      ['search', '-n', '2', '--limit', '3', 'q'],
      ['search', '--paths', 'x', 'q'],
      ['search', '--path', 'x'],
      ['search', '--path', 'x', '--', 'a', 'b'],
      ['search', 'q', '--', 'r'],
    ]) {
      try {
        parseArguments(args);
        throw new Error('unexpected success');
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        const response = errorResponse(error);
        expect(response.error.code).toBe('ARGUMENT_INVALID');
        expect(JSON.stringify(response)).not.toContain('DUMMY_SECRET');
      }
    }
  });
  test('unexpected failures never expose the exception message', () => {
    expect(errorResponse(new Error('DUMMY_SECRET'))).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'The operation failed unexpectedly.',
        action:
          'Retry once. If it repeats, report it at https://github.com/iglo-tech/iglo.memory/issues.',
        retryable: false,
      },
    });
  });
});
