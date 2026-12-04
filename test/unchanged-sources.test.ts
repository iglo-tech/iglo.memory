import { afterEach, expect, spyOn, test } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { racyAfterNow, scanSources, type StoredSource } from '@/src/chunks';
import type { Config } from '@/src/config';
import * as files from '@/src/files';
import { prepare } from '@/src/prepare';
import { status } from '@/src/search';
import {
  indexPath,
  parseSnapshot,
  readSnapshot,
  SCANNER,
  scanClock,
  storedSources,
} from '@/src/store';
import { cleanup, repository } from '@/test/helpers';
afterEach(cleanup);

const config: Config = {
  project: 'fixture',
  embedding: { model: 'openai/text-embedding-3-small' },
};
const model = config.embedding.model;
function setup() {
  const root = repository();
  mkdirSync(join(root, '.agent/knowledge'), { recursive: true });
  mkdirSync(join(root, '.agent/decisions'));
  writeFileSync(join(root, '.agent/memory.json'), JSON.stringify(config));
  return root;
}
const note = (topic: string) =>
  `# ${topic}\n\nThe ${topic} note explains one decision.\n\n- first ${topic} point\n- second ${topic} point\n`;
const path = (root: string, name: string) => join(root, '.agent/knowledge', name);
/** Every time before the far future is settled: these tests choose what is racy. */
const settled = { racyAfter: BigInt(Date.now() + 3_600_000) * 1_000_000n };
/** What a snapshot of `scan` would hand back to the next scan. */
function previousOf(scan: ReturnType<typeof scanSources>): Map<string, StoredSource> {
  return new Map(
    scan.sources.map((document) => {
      const chunks = scan.chunks.filter((chunk) => chunk.source === document.source);
      const ids = new Set(chunks.map((chunk) => chunk.passageId));
      return [
        document.source,
        { document, chunks, items: scan.items.filter((item) => ids.has(item.parent)) },
      ];
    }),
  );
}
const scan = (
  root: string,
  previous = new Map<string, StoredSource>(),
  racyAfter = settled.racyAfter,
) => scanSources(root, config.project, model, { previous, racyAfter });
const withoutStats = (result: ReturnType<typeof scanSources>) =>
  result.sources.map(({ stat: _stat, ...document }) => document);
/** A whole second an hour ago, which `utimesSync` restores exactly. */
const PAST = Math.floor(Date.now() / 1000) - 3600;
/** Writes `text` with its modification time set to `PAST`. */
function write(file: string, text: string) {
  writeFileSync(file, text);
  utimesSync(file, PAST, PAST);
}

test('an unchanged file is not read again and yields what reading it yields', () => {
  const root = setup();
  for (const name of ['a.md', 'b.md', 'c.md']) writeFileSync(path(root, name), note(name));
  const first = scan(root);
  expect(first.unchanged).toBe(0);
  expect(first.sources.every((document) => document.stat)).toBe(true);
  const second = scan(root, previousOf(first));
  expect(second.unchanged).toBe(3);
  expect(second.chunks).toEqual(first.chunks);
  expect(second.items).toEqual(first.items);
  expect(second.items.length).toBeGreaterThan(0);
  expect(second.sources).toEqual(first.sources);
  // The proof that it was not read: a stored record that no longer matches the
  // content is believed while the status matches. That is the trade-off.
  const previous = previousOf(first);
  previous.get('.agent/knowledge/a.md')!.chunks[0]!.text = 'stored';
  expect(scan(root, previous).chunks[0]!.text).toBe('stored');
});

test('same size and restored mtime are caught by the change time; other changes are read', () => {
  const root = setup();
  for (const name of ['a.md', 'b.md', 'c.md', 'd.md']) write(path(root, name), note(name));
  const first = scan(root);
  const before = statSync(path(root, 'a.md'), { bigint: true });
  // Same size, same mtime: only ctime tells (and ino stays).
  const edited = note('a.md').replace('first', 'FIRST');
  expect(edited.length).toBe(note('a.md').length);
  Bun.sleepSync(20);
  write(path(root, 'a.md'), edited);
  const after = statSync(path(root, 'a.md'), { bigint: true });
  expect([after.size, after.mtimeNs, after.ino]).toEqual([before.size, before.mtimeNs, before.ino]);
  expect(after.ctimeNs).not.toBe(before.ctimeNs);
  // Size change.
  writeFileSync(path(root, 'b.md'), note('b.md') + '\nMore.\n');
  // Renamed: a new path is read, the old one is gone.
  renameSync(path(root, 'c.md'), path(root, 'e.md'));
  // Deleted.
  rmSync(path(root, 'd.md'));
  const second = scan(root, previousOf(first));
  expect(second.unchanged).toBe(0);
  expect(second.sources.map((document) => document.source)).toEqual([
    '.agent/knowledge/a.md',
    '.agent/knowledge/b.md',
    '.agent/knowledge/e.md',
  ]);
  expect(second.chunks.find((chunk) => chunk.source.endsWith('a.md'))!.text).toContain('FIRST');
  expect(second.chunks.some((chunk) => chunk.text.includes('More.'))).toBe(true);
  // Every result is what a scan without a previous snapshot reads.
  const fresh = scan(root);
  expect(second.chunks).toEqual(fresh.chunks);
  expect(second.items).toEqual(fresh.items);
  expect(withoutStats(second)).toEqual(withoutStats(fresh));
});

// User space cannot set a change time, so every edit, copy or rename moves it:
// size, mtime and inode are second guards that no test can isolate from it.
test('a file replaced by another inode with equal content, size and mtime is read again', () => {
  const root = setup();
  write(path(root, 'a.md'), note('a'));
  const first = scan(root);
  const before = statSync(path(root, 'a.md'), { bigint: true });
  copyFileSync(path(root, 'a.md'), path(root, 'copy'));
  utimesSync(path(root, 'copy'), PAST, PAST);
  renameSync(path(root, 'copy'), path(root, 'a.md'));
  const after = statSync(path(root, 'a.md'), { bigint: true });
  expect([after.size, after.mtimeNs]).toEqual([before.size, before.mtimeNs]);
  expect(after.ino).not.toBe(before.ino);
  expect(scan(root, previousOf(first)).unchanged).toBe(0);
});

test('recent or future times, and files read without a status, are not recorded', () => {
  const root = setup();
  writeFileSync(path(root, 'a.md'), note('a'));
  writeFileSync(path(root, 'b.md'), note('b'));
  // Just written: inside the racy window of a scan starting now.
  const racy = scan(root, new Map(), racyAfterNow());
  expect(racy.sources.map((document) => document.stat)).toEqual([undefined, undefined]);
  // Clock skew: a modification time ahead of the scan's clock.
  const future = Date.now() / 1000 + 3600;
  utimesSync(path(root, 'b.md'), future, future);
  const skewed = scan(root, new Map(), BigInt(Date.now() + 60_000) * 1_000_000n);
  expect(skewed.sources[0]!.stat).toBeDefined();
  expect(skewed.sources[1]!.stat).toBeUndefined();
  // A previous record without a status is read again, and nothing breaks.
  const second = scan(root, previousOf(racy));
  expect(second.unchanged).toBe(0);
  expect(second.chunks).toEqual(racy.chunks);
});

test('a file that changes while it is read gets no status record', () => {
  const root = setup();
  write(path(root, 'a.md'), note('a'));
  write(path(root, 'b.md'), note('b'));
  const real = files.readBytesWithStat;
  // a.md reads as unstable, as when its size or times change during the read.
  const spy = spyOn(files, 'readBytesWithStat').mockImplementation((file) => {
    const read = real(file);
    return file.endsWith('a.md') ? { ...read, stable: false } : read;
  });
  let result: ReturnType<typeof scanSources>;
  try {
    result = scan(root);
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
  }
  expect(result.sources[0]!.stat).toBeUndefined();
  expect(result.sources[1]!.stat).toBeDefined();
  // The content is still indexed, and the next scan reads a.md again.
  const stable = scan(root);
  expect(withoutStats(result)).toEqual(withoutStats(stable));
  expect(result.chunks).toEqual(stable.chunks);
  expect(scan(root, previousOf(result)).unchanged).toBe(1);
});

test('the scan clock is never later than the wall clock, less the racy window', () => {
  const root = setup();
  mkdirSync(indexPath(root));
  const before = racyAfterNow();
  const clock = scanClock(root);
  expect(clock).toBeLessThanOrEqual(racyAfterNow());
  expect(before - clock).toBeLessThan(5_000_000_000n);
  // Without an index folder, the wall clock alone.
  expect(scanClock(join(root, 'missing'))).toBeLessThanOrEqual(racyAfterNow());
});

test('prepare reuses unchanged files across runs, with no paid call, and status trusts them too', async () => {
  const root = setup();
  for (const name of ['a.md', 'b.md', 'c.md']) write(path(root, name), note(name));
  let embedded = 0;
  const embedding = async (inputs: string[]) => {
    embedded += inputs.length;
    return inputs.map(() => [1, 0]);
  };
  const messages: string[] = [];
  const run = () =>
    prepare(
      root,
      config,
      embedding,
      () => 'dummy',
      (message) => messages.push(message),
    );
  // Just written (change time now): nothing is settled yet, so nothing is recorded.
  await run();
  expect(readSnapshot(root, config).sources.every((document) => !document.stat)).toBe(true);
  Bun.sleepSync(2100);
  await run();
  const recorded = readSnapshot(root, config);
  expect(recorded.scanner).toBe(SCANNER);
  expect(recorded.sources.every((document) => document.stat)).toBe(true);
  const paid = embedded;
  messages.length = 0;
  const unchanged = await run();
  expect(messages[0]).toStartWith('Scanned 3 documents (3 unchanged, not read again):');
  expect(embedded).toBe(paid);
  expect(unchanged.cost.requests).toBe(0);
  const again = readSnapshot(root, config);
  expect({ ...again, preparedAt: '' }).toEqual({ ...recorded, preparedAt: '' });
  expect((await status(root, config)).freshness).toEqual({
    status: 'fresh',
    changed: 0,
    added: 0,
    removed: 0,
  });
  // Same size, mtime restored: status and prepare both read it.
  const file = path(root, 'b.md');
  const before = statSync(file, { bigint: true });
  write(file, note('b.md').replace('second', 'SECOND'));
  expect(statSync(file, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
  expect((await status(root, config)).freshness).toMatchObject({ status: 'stale', changed: 1 });
  messages.length = 0;
  await run();
  expect(messages[0]).toStartWith('Scanned 3 documents (2 unchanged, not read again):');
  const edited = readSnapshot(root, config);
  expect(edited.chunks.some((chunk) => chunk.text.includes('SECOND'))).toBe(true);
  // Just modified: read, but not recorded until it settles.
  expect(edited.sources.find((document) => document.source.endsWith('b.md'))!.stat).toBeUndefined();
});

test('an older snapshot, another build or a malformed status falls back to reading', async () => {
  const root = setup();
  for (const name of ['a.md', 'b.md']) writeFileSync(path(root, name), note(name));
  Bun.sleepSync(2100);
  const embedding = async (inputs: string[]) => inputs.map(() => [1, 0]);
  const messages: string[] = [];
  const run = () =>
    prepare(
      root,
      config,
      embedding,
      () => 'dummy',
      (message) => messages.push(message),
    );
  await run();
  const file = join(indexPath(root), 'snapshot.json');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  expect(storedSources(parseSnapshot(stored, config)).size).toBe(2);
  // Another build recorded the statuses: they are not trusted.
  expect(storedSources(parseSnapshot({ ...stored, scanner: 'other' }, config)).size).toBe(0);
  // A snapshot from before file statuses (v0.1.12) still works and is read in full.
  const { scanner: _scanner, ...older } = stored;
  older.sources = stored.sources.map(
    ({ stat: _stat, ...document }: Record<string, unknown>) => document,
  );
  writeFileSync(file, JSON.stringify(older) + '\n');
  expect(readSnapshot(root, config).scanner).toBeUndefined();
  messages.length = 0;
  await run();
  expect(messages[0]).toStartWith('Scanned 2 documents (0 unchanged, not read again):');
  messages.length = 0;
  await run();
  expect(messages[0]).toStartWith('Scanned 2 documents (2 unchanged, not read again):');
  // A malformed status makes the snapshot invalid, as any other malformed field.
  for (const stat of [
    { size: -1, mtime: '1', ctime: '1', ino: '1' },
    { size: 1, mtime: 1, ctime: '1', ino: '1' },
    { size: 1, mtime: '1', ctime: '01', ino: '1' },
    { size: 1, mtime: '1', ctime: '1', ino: '1', extra: true },
    null,
  ]) {
    const sources = [{ ...stored.sources[0], stat }, ...stored.sources.slice(1)];
    expect(() => parseSnapshot({ ...stored, sources }, config)).toThrow();
  }
  expect(() => parseSnapshot({ ...stored, scanner: 1 }, config)).toThrow();
});
