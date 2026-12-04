import { describe, expect, test } from 'bun:test';
import { parseArguments } from '@/src/arguments';
import { AppError, errorResponse } from '@/src/errors';

describe('command contract', () => {
  test('only the six commands and explicit reset are accepted', () => {
    expect(parseArguments(['init'])).toEqual({ name: 'init', resetCredentials: false });
    expect(parseArguments(['init', '--reset-credentials'])).toEqual({
      name: 'init',
      resetCredentials: true,
    });
    expect(parseArguments(['--version'])).toEqual({ name: 'version' });
    for (const name of ['prepare', 'status', 'gc'] as const)
      expect(parseArguments([name])).toEqual({ name });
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
      ['search'],
      ['search', '  '],
      ['search', '--api-key'],
      ['search', 'a', 'b'],
      ['get'],
      ['get', '--'],
      ['get', '--', 'sha256:a'],
      ['get', 'sha256:a', '--help'],
      ['DUMMY_SECRET'],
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
