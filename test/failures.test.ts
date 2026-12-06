import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { activeProfile, profileShort } from '@/src/vectors';
import { join } from 'node:path';
import { saveCredential } from '@/src/credentials';
import { prepare } from '@/src/prepare';
import { cleanup, fixture, repository } from '@/test/helpers';
import type { Config } from '@/src/config';
afterEach(cleanup);

test('failed credential save retains old bytes and leaves no temporary file', () => {
  const home = fixture();
  saveCredential('old-dummy', home);
  const dir = join(home, '.config/iglo.memory');
  const path = join(dir, 'credentials.json');
  const old = readFileSync(path);
  chmodSync(dir, 0o500);
  try {
    expect(() => saveCredential('new-dummy', home)).toThrow('Could not save credentials');
    expect(readFileSync(path)).toEqual(old);
    expect(readdirSync(dir)).toEqual(['credentials.json']);
  } finally {
    chmodSync(dir, 0o700);
  }
});

test('a prepare that cannot write the store fails and keeps every stored vector', async () => {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  const path = join(root, '.agent/knowledge/a.md');
  writeFileSync(path, 'original');
  const config: Config = { project: 'p', embedding: { model: 'test' } };
  const embed = async (inputs: string[]) => inputs.map(() => [1, 0]);
  await prepare(root, config, embed, () => 'dummy');
  const profile = join(root, '.agent/memory-vectors/v1', profileShort(activeProfile('test')));
  const folders = [profile, ...readdirSync(profile).map((name) => join(profile, name))];
  const listing = () => readdirSync(profile, { recursive: true }).sort();
  const before = listing();
  writeFileSync(path, 'changed');
  for (const folder of folders) chmodSync(folder, 0o555);
  try {
    await expect(prepare(root, config, embed, () => 'dummy')).rejects.toThrow(
      'Could not write the vector store',
    );
    expect(listing()).toEqual(before);
  } finally {
    for (const folder of folders) chmodSync(folder, 0o755);
  }
  // The original note's vector is still there: nothing is embedded again.
  writeFileSync(path, 'original');
  expect(
    (
      await prepare(root, config, embed, () => {
        throw new Error('unexpected credential');
      })
    ).reusedVectors,
  ).toBe(1);
});
