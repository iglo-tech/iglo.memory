import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readdirSync,
  statSync,
  fstatSync,
  type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SOURCES } from '@/src/config';
import { AppError } from '@/src/errors';
import { parseFrontmatter, type Metadata } from '@/src/frontmatter';
import { missing, readBytes, readBytesWithStat } from '@/src/files';
import { budgetFor, QWEN_MODEL } from '@/src/token-budget';

/**
 * Part of the embedding profile and of `SCANNER` (store.ts): within one version
 * and chunker, `prepare` reuses the stored passages of unchanged files. Any
 * change to chunking or list-item extraction must bump `CHUNKER`, otherwise
 * unchanged files keep their old passages.
 */
export const CHUNKER = 'markdown-lossless-v3';
// The static form skips a hasher object per call: about twice as fast for short inputs.
export const sha256 = (value: string | Uint8Array): string =>
  Bun.CryptoHasher.hash('sha256', value, 'hex');
/**
 * Orders strings as `Buffer.compare` orders their UTF-8 bytes, which is code point
 * order, without allocating. UTF-16 code unit order differs from it only between
 * surrogates and U+E000–U+FFFF, so those two ranges swap places. Inputs must be
 * well-formed (`parseSnapshot` enforces it for stored paths; passage IDs are hex
 * digests): `Buffer.from` would replace a lone surrogate with U+FFFD.
 */
export function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    let x = a.charCodeAt(i),
      y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800) x += x >= 0xe000 ? -0x800 : 0x2000;
    if (y >= 0xd800) y += y >= 0xe000 ? -0x800 : 0x2000;
    return x < y ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}
export type Chunk = {
  source: string;
  heading: string;
  headings: string[];
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  text: string;
  chunkHash: string;
  passageId: string;
};
export type SourceDocument = {
  source: string;
  sourceHash: string;
  length: number;
  lineStarts: number[];
  spans: (
    | { start: number; end: number; passageId: string }
    | { start: number; end: number; text: string }
  )[];
  /** The note's frontmatter metadata (src/frontmatter.ts); absent when it has none. */
  metadata?: Metadata;
  /** Set when the file was read cleanly and not too recently; see `FileStat`. */
  stat?: FileStat;
};
/**
 * A list item or table row of a passage, indexed on its own next to the passage
 * (`parent`) so that one fact in a long list is not diluted by its neighbours.
 * `lead` is context that precedes it in the embedded and reranked input: the
 * table's header row, or the first line of each enclosing list item. The span
 * (`start`, `end`, `text`) is the item's own lines, inside the parent's span.
 */
export type Item = Chunk & { parent: string; lead: string };
/** `Array.from(text).length` without the array: code points, a lone surrogate counting one. */
export function codePointLength(text: string): number {
  let length = text.length;
  for (let i = 0; i < text.length - 1; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0xd800 || unit > 0xdbff) continue;
    const next = text.charCodeAt(i + 1);
    if (next >= 0xdc00 && next <= 0xdfff) {
      length--;
      i++;
    }
  }
  return length;
}
/** The embedded input of a passage or item. */
export function formattedInput(
  project: string,
  chunk: Pick<Chunk, 'source' | 'headings' | 'text'> & { lead?: string },
  model = QWEN_MODEL,
): string {
  return (
    budgetFor(model).context(project, chunk.source, chunk.headings) +
    (chunk.lead ?? '') +
    chunk.text
  );
}
/**
 * The context prefix a stored passage was embedded with, when its embedded
 * input hashes to `chunkHash`; otherwise undefined. The complete form is tried
 * first: prepare uses it whenever it fits 256 tokens, and when it matches no
 * tokens are counted. Its 256-token cap is then not checked again (see
 * docs/decisions.md, "Faster search: overlap, earlier hedge, packed index").
 * The answer is not memoized, so it never stands in for `context` elsewhere.
 */
export function storedPrefix(
  project: string,
  chunk: Pick<Chunk, 'source' | 'headings' | 'text'>,
  model: string,
  chunkHash: string,
): string | undefined {
  const budget = budgetFor(model);
  const complete = budget.completeContext(project, chunk.source, chunk.headings);
  if ('sha256:' + sha256(complete + chunk.text) === chunkHash) return complete;
  const prefix = budget.context(project, chunk.source, chunk.headings);
  if (prefix !== complete && 'sha256:' + sha256(prefix + chunk.text) === chunkHash) return prefix;
  return undefined;
}

/** The line after a leading YAML frontmatter block's closing delimiter; 0 means none. */
function frontmatterEnd(lines: string[]): number {
  if (/^---[ \t]*$/.test(lines[0] ?? '') && lines[1]?.trim()) {
    for (let i = 1; i < lines.length; i++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!)) return i + 1;
      if (!/^(?:[ \t]|$|#|-(?:[ \t]|$)|[^\s#:][^:]*:(?:[ \t]|$))/.test(lines[i]!)) return 0;
    }
  }
  return 0;
}

export function chunkSource(
  project: string,
  source: string,
  markdown: string,
  model = QWEN_MODEL,
): { document: SourceDocument; chunks: Chunk[] } {
  if (!markdown.isWellFormed()) throw new AppError('SOURCE_INVALID');
  const text = markdown.replace(/\r\n?/g, '\n');
  const chars = Array.from(text);
  const lines = text.split('\n');
  // Ignore a leading BOM only for Markdown syntax; source coordinates retain it.
  if (lines[0]?.startsWith('\uFEFF')) lines[0] = lines[0].slice(1);
  const lineStarts = [0];
  for (let i = 0; i < chars.length; i++) if (chars[i] === '\n') lineStarts.push(i + 1);
  const document: SourceDocument = {
    source,
    sourceHash: 'sha256:' + sha256(text),
    length: chars.length,
    lineStarts,
    spans: [],
  };
  const chunks: Chunk[] = [];
  const budget = budgetFor(model);
  const softBudget = budgetFor();
  type Section = { start: number; end: number; headings: string[] };
  const sections: Section[] = [];
  const ancestry: { level: number; title: string }[] = [];
  let sectionStart = 0,
    headings: string[] = [],
    fence = '',
    fenceSize = 0;
  const markerOf = (line: string) => /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  const opens = (marker: RegExpExecArray | null) =>
    marker && !(marker[1]![0] === '`' && marker[2]!.includes('`'));
  // A leading YAML frontmatter block is body text, never heading syntax. It opens
  // with `---` on the first line and closes at the next `---` or `...` line. As in
  // Pandoc, a blank second line means the opening `---` is a thematic break.
  // Every line before the closing one must look like part of a YAML mapping:
  // indented (block scalars, nesting), blank, a `#` comment, a `-` list item or a
  // `key:` entry. Any other line means the `---` was not frontmatter, so a stray
  // opening `---` cannot swallow the document up to a later thematic break.
  // `frontmatter` is the line after the closing delimiter; 0 means none.
  const frontmatter = frontmatterEnd(lines);
  // Its metadata, between the opening and the closing delimiter.
  const metadata = frontmatter ? parseFrontmatter(lines.slice(1, frontmatter - 1)) : undefined;
  if (metadata) document.metadata = metadata;
  const onlyBlank = (start: number, end: number) =>
    lines.slice(start, end).every((line) => !line.trim());
  for (let i = frontmatter; i < lines.length; i++) {
    const line = lines[i]!,
      marker = markerOf(line);
    if (fence) {
      if (marker && marker[1]![0] === fence && marker[1]!.length >= fenceSize && !marker[2]!.trim())
        fence = '';
      continue;
    }
    if (opens(marker)) {
      fence = marker![1]![0]!;
      fenceSize = marker![1]!.length;
      continue;
    }
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*?)|[ \t]*)$/.exec(line);
    const setext =
      line.trim() && !/^(?: {4}|\t)/.test(line)
        ? /^ {0,3}(=+|-+)\s*$/.exec(lines[i + 1] ?? '')
        : null;
    if (!atx && !setext) continue;
    const level = atx ? atx[1]!.length : setext![1]![0] === '=' ? 1 : 2;
    const title = atx ? (atx[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim() : line.trim();
    // Frontmatter followed only by blank lines joins the first heading's section,
    // so it never forms a passage of its own.
    const joins = frontmatter && !sections.length && onlyBlank(frontmatter, i);
    if (!joins) {
      sections.push({ start: sectionStart, end: i, headings });
      sectionStart = i;
    }
    while (ancestry.length && ancestry.at(-1)!.level >= level) ancestry.pop();
    ancestry.push({ level, title });
    headings = ancestry.map((item) => item.title);
    if (setext) i++;
  }
  sections.push({ start: sectionStart, end: lines.length, headings });
  const offset = (line: number) => lineStarts[line] ?? chars.length;
  const lineAt = (position: number) => {
    let low = 0,
      high = lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (lineStarts[mid]! <= position) low = mid + 1;
      else high = mid - 1;
    }
    return high + 1;
  };
  function emit(start: number, end: number, chain: string[]) {
    if (end <= start) return;
    const body = chars.slice(start, end).join('');
    if (!body.trim()) {
      document.spans.push({ start, end, text: body });
      return;
    }
    const passageId = 'sha256:' + sha256(JSON.stringify([source, start, end, sha256(body)]));
    const chunk: Chunk = {
      source,
      heading: chain.at(-1) ?? '',
      headings: [...chain],
      start,
      end,
      startLine: lineAt(start),
      endLine: lineAt(end - 1),
      text: body,
      passageId,
      chunkHash: '',
    };
    chunk.chunkHash = 'sha256:' + sha256(formattedInput(project, chunk, model));
    chunks.push(chunk);
    document.spans.push({ start, end, passageId });
  }
  for (const section of sections) {
    const prefix = budget.context(project, source, section.headings);
    const fits = (start: number, end: number) =>
      budget.fitsDocument(prefix, chars.slice(start, end).join(''));
    const blocks: { start: number; end: number; code: boolean }[] = [];
    let blockStart = section.start;
    let code = false;
    fence = '';
    fenceSize = 0;
    // Frontmatter is one block that stays intact when it fits, like code.
    if (section.start === 0 && frontmatter) {
      blocks.push({ start: 0, end: offset(frontmatter), code: true });
      blockStart = frontmatter;
    }
    for (let i = blockStart; i < section.end; i++) {
      const line = lines[i]!,
        marker = markerOf(line);
      if (opens(marker) || /^(?: {4}|\t)/.test(line)) code = true;
      if (fence) {
        if (
          marker &&
          marker[1]![0] === fence &&
          marker[1]!.length >= fenceSize &&
          !marker[2]!.trim()
        )
          fence = '';
      } else if (opens(marker)) {
        fence = marker![1]![0]!;
        fenceSize = marker![1]!.length;
      } else if (!line.trim()) {
        let next = i + 1;
        while (next < section.end && !lines[next]!.trim()) next++;
        if (/^(?: {4}|\t)/.test(lines[blockStart] ?? '') && /^(?: {4}|\t)/.test(lines[next] ?? ''))
          continue;
        blocks.push({ start: offset(blockStart), end: offset(i + 1), code });
        code = false;
        blockStart = i + 1;
      }
    }
    if (blockStart < section.end)
      blocks.push({ start: offset(blockStart), end: offset(section.end), code });
    let pending: { start: number; end: number } | undefined;
    const flush = () => {
      if (pending) emit(pending.start, pending.end, section.headings);
      pending = undefined;
    };
    for (const block of blocks) {
      if (
        pending &&
        softBudget.count(chars.slice(pending.start, block.end).join('')) <= 500 &&
        fits(pending.start, block.end)
      ) {
        pending.end = block.end;
        continue;
      }
      flush();
      if (
        fits(block.start, block.end) &&
        (block.code || softBudget.count(chars.slice(block.start, block.end).join('')) <= 500)
      ) {
        pending = block;
        continue;
      }
      let start = block.start;
      while (start < block.end) {
        if (
          fits(start, block.end) &&
          softBudget.count(chars.slice(start, block.end).join('')) <= 500
        ) {
          emit(start, block.end, section.headings);
          break;
        }
        let low = 1,
          high = Math.min(block.end - start, 16000),
          length = 0;
        while (low <= high) {
          const mid = (low + high) >>> 1;
          const body = chars.slice(start, start + mid).join('');
          if (softBudget.count(body) <= 500 && budget.fitsDocument(prefix, body)) {
            length = mid;
            low = mid + 1;
          } else high = mid - 1;
        }
        // A soft-target miss is not evidence of an impossible hard budget.
        // The bounded context leaves ample room for one Unicode code point.
        if (!length) {
          length = 1;
          if (!fits(start, start + length)) throw new AppError('SOURCE_INVALID');
        }
        let end = start + length;
        for (const boundary of [
          (char: string) => char === '\n',
          (char: string) => /\s/u.test(char),
        ]) {
          let found = false;
          for (let i = end - 1; i >= start; i--)
            if (boundary(chars[i]!) && fits(start, i + 1)) {
              end = i + 1;
              found = true;
              break;
            }
          if (found) break;
        }
        if (!fits(start, end)) throw new AppError('SOURCE_INVALID');
        emit(start, end, section.headings);
        start = end;
      }
    }
    flush();
  }
  return { document, chunks };
}
export function chunkMarkdown(
  project: string,
  source: string,
  markdown: string,
  model = QWEN_MODEL,
): Chunk[] {
  return chunkSource(project, source, markdown, model).chunks;
}
const BULLET = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+\S/;
const BULLET_MARKER = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const TABLE_DELIMITER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const width = (indent: string) => indent.replace(/\t/g, '    ').length;
/**
 * The list items and table rows of one passage, each as its own unit (see
 * `Item`). A unit with no letter or digit after its marker, or one too large to
 * embed, is skipped. A passage left with fewer than two units gets none: the
 * passage is then already as focused as its unit. Fenced code, indented code, headings and
 * a leading frontmatter block never form units. A list item spans its first line
 * and its continuation lines, up to its first nested item; a nested item's lead
 * is the first line of each enclosing item. A table row's lead is the header
 * row. Pure: the same passage always yields the same items, so a snapshot
 * stores only their vectors and derives the rest (src/store.ts).
 */
/**
 * `prefix`, when given, is the passage's context prefix as already verified
 * (`storedPrefix`); otherwise it is derived.
 */
export function chunkItems(
  project: string,
  chunk: Chunk,
  model = QWEN_MODEL,
  prefix?: string,
): Item[] {
  const lines = chunk.text.split('\n');
  // Line starts in code points (item coordinates) and in UTF-16 units (slicing).
  const starts: number[] = [];
  const utf16: number[] = [];
  let position = 0,
    offset16 = 0;
  for (const line of lines) {
    starts.push(position);
    utf16.push(offset16);
    position += codePointLength(line) + 1;
    offset16 += line.length + 1;
  }
  const syntax = lines.slice();
  if (chunk.start === 0 && syntax[0]?.startsWith('﻿')) syntax[0] = syntax[0].slice(1);
  const units: { first: number; last: number; lead: string }[] = [];
  let current: { first: number; last: number; lead: string } | undefined;
  let open: { indent: number; line: string }[] = [];
  let header: string | undefined;
  let blank = false,
    fence = '',
    fenceSize = 0;
  const close = () => {
    if (current) units.push(current);
    current = undefined;
  };
  const reset = () => {
    close();
    open = [];
    header = undefined;
  };
  for (let i = chunk.start === 0 ? frontmatterEnd(syntax) : 0; i < syntax.length; i++) {
    const line = syntax[i]!;
    const marker = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[2]![0] === fence && marker[2]!.length >= fenceSize && !marker[3]!.trim())
        fence = '';
      if (current) current.last = i;
      continue;
    }
    if (marker && !(marker[2]![0] === '`' && marker[3]!.includes('`'))) {
      // A fence indented under an open item belongs to it; any other is code.
      if (!(current && !header && width(marker[1]!) >= 2)) reset();
      fence = marker[2]![0]!;
      fenceSize = marker[2]!.length;
      if (current) current.last = i;
      continue;
    }
    if (!line.trim()) {
      blank = true;
      if (header) reset();
      continue;
    }
    const wasBlank = blank;
    blank = false;
    const bullet = BULLET.exec(line);
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) reset();
    else if (bullet && !THEMATIC_BREAK.test(line) && (width(bullet[1]!) <= 3 || open.length)) {
      close();
      header = undefined;
      const indent = width(bullet[1]!);
      while (open.length && open.at(-1)!.indent >= indent) open.pop();
      current = { first: i, last: i, lead: open.map((item) => item.line.trim() + '\n').join('') };
      open.push({ indent, line });
    } else if (header && line.includes('|')) {
      close();
      current = { first: i, last: i, lead: header };
    } else if (
      line.includes('|') &&
      i + 1 < syntax.length &&
      syntax[i + 1]!.includes('-') &&
      TABLE_DELIMITER.test(syntax[i + 1]!)
    ) {
      reset();
      header = line.trim() + '\n';
      i++;
    } else if (current && !header && (!wasBlank || /^[ \t]/.test(line))) current.last = i;
    else reset();
  }
  close();
  if (units.length < 2) return [];
  const budget = budgetFor(model);
  // The same prefix formattedInput builds; computed once for every item here.
  prefix ??= budget.context(project, chunk.source, chunk.headings);
  const items: Item[] = [];
  for (const unit of units) {
    const offset = starts[unit.first]!;
    const end = starts[unit.last]! + codePointLength(lines[unit.last]!);
    // Lines split at a newline, so these UTF-16 offsets are the same code point span.
    const text = chunk.text.slice(utf16[unit.first]!, utf16[unit.last]! + lines[unit.last]!.length);
    if (!/[\p{L}\p{N}]/u.test(text.replace(BULLET_MARKER, ''))) continue;
    const start = chunk.start + offset;
    const item: Item = {
      source: chunk.source,
      heading: chunk.heading,
      headings: [...chunk.headings],
      start,
      end: chunk.start + end,
      startLine: chunk.startLine + unit.first,
      endLine: chunk.startLine + unit.last,
      text,
      lead: unit.lead,
      parent: chunk.passageId,
      passageId:
        'sha256:' +
        sha256(JSON.stringify(['item', chunk.source, start, chunk.start + end, sha256(text)])),
      chunkHash: '',
    };
    if (!budget.fitsDocument(prefix, item.lead + text)) continue;
    item.chunkHash = 'sha256:' + sha256(prefix + item.lead + text);
    items.push(item);
  }
  return items.length < 2 ? [] : items;
}
/**
 * A source file's status when it was read: size in bytes, modification and
 * change times in nanoseconds and inode number, as decimal strings. While all
 * four still match, `prepare` reuses the file's stored passages instead of
 * reading it again (docs/decisions.md, "Skip re-reading unchanged files").
 */
export type FileStat = { size: number; mtime: string; ctime: string; ino: string };
/**
 * A file whose modification or change time is this close to the start of the
 * scan, or later, gets no `FileStat`: it may change again within the same
 * timestamp (coarse file system clocks) and keep all four values ("racy git").
 */
export const RACY_WINDOW_NS = 2_000_000_000n;
function fileStat(stat: BigIntStats): FileStat {
  return {
    size: Number(stat.size),
    mtime: String(stat.mtimeNs),
    ctime: String(stat.ctimeNs),
    ino: String(stat.ino),
  };
}
/**
 * Whether the file at `path` is a regular file whose status still matches `stored`.
 * The change time catches an edit with the mtime set back: on POSIX file systems
 * with a real change time, user space cannot set it. On FAT/exFAT or sshfs it may
 * track the mtime, so there a same-size edit with the mtime restored can go
 * unnoticed (the same limitation as Git).
 */
function unchanged(path: string, stored: FileStat | undefined): boolean {
  if (!stored) return false;
  const stat = lstatSync(path, { bigint: true });
  return (
    stat.isFile() &&
    Number(stat.size) === stored.size &&
    String(stat.mtimeNs) === stored.mtime &&
    String(stat.ctimeNs) === stored.ctime &&
    String(stat.ino) === stored.ino
  );
}
/** Why a source path failed: a fixed vocabulary, never exception text. */
type SourceProblem =
  | 'symlink'
  | 'not_directory'
  | 'not_regular_file'
  | 'unreadable'
  | 'invalid_filename'
  | 'invalid_utf8'
  | 'unprocessable';
/** How many offending paths SOURCE_INVALID lists; `fileCount` has the total. */
const SOURCE_INVALID_LIMIT = 20;
class SourceFailure extends Error {
  constructor(readonly reason: SourceProblem) {
    super(reason);
  }
}
/** A system call's error as a reason; a refused symlink is ELOOP under O_NOFOLLOW. */
function osProblem(error: unknown): SourceProblem | undefined {
  if (!(error instanceof Error && 'syscall' in error && 'code' in error)) return undefined;
  return error.code === 'ELOOP'
    ? 'symlink'
    : error.code === 'ENOTDIR'
      ? 'not_directory'
      : 'unreadable';
}
function problemOf(error: unknown): SourceProblem {
  if (error instanceof SourceFailure) return error.reason;
  return osProblem(error) ?? 'unprocessable';
}
/** Reads a source file with `reader`; a failure without an errno is a non-regular file. */
function readSource<T>(path: string, reader: (path: string) => T): T {
  try {
    return reader(path);
  } catch (error) {
    throw new SourceFailure(osProblem(error) ?? 'not_regular_file');
  }
}
function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SourceFailure('invalid_utf8');
  }
}
/** Whether `path` is a real directory, or why not; a missing one throws ENOENT. */
function checkDirectory(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new SourceFailure('symlink');
  if (!stat.isDirectory()) throw new SourceFailure('not_directory');
}
/** Whether `path` is a real directory (false: missing), or why not. */
function presentDirectory(path: string): boolean {
  try {
    checkDirectory(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}
/**
 * Whether a listed name lost bytes that are not UTF-8: `readdirSync` turns them
 * into U+FFFD, so the joined path names no file. A real U+FFFD still resolves;
 * a name that also lost bytes and decodes the same is caught as a repeat in the
 * listing (see `walkSources`).
 */
function invalidName(path: string, name: string): boolean {
  if (!name.includes('\uFFFD')) return false;
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return missing(error);
  }
}
/** The folder of this process's open descriptors, where the walk can go by descriptor. */
const PROC = process.platform === 'linux' ? '/proc/self/fd' : undefined;
const FOLDER = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
/**
 * Opens the folder at `path` without following a symlink in its last part.
 * Linux refuses a symlink there with ENOTDIR under `O_DIRECTORY`, like a file,
 * so a refusal is told apart with `lstat`.
 */
function openFolder(path: string): number {
  try {
    return openSync(path, FOLDER);
  } catch (error) {
    if (osProblem(error) !== 'unreadable') checkDirectory(path);
    throw error;
  }
}
/**
 * A folder being walked. `path` lists it and, with `/` and a name, reaches its
 * entries. With `fd`, `path` is `/proc/self/fd/<fd>`, which resolves to the open
 * folder whatever later happens to the path it was opened at (`at`).
 */
type Folder = { path: string; fd?: number; at: string };
/** Options of `walkSources`, for tests. */
export type WalkOptions = {
  /**
   * The folder of this process's open descriptors: `/proc/self/fd` on Linux,
   * none elsewhere. When it does not resolve an open folder, the walk goes by path.
   */
  proc?: string;
  /** Called with a folder's repository-relative path right before it is listed. */
  listing?: (relative: string) => void;
};
/**
 * Visits every indexed Markdown file under the source roots (`sources`, in
 * their order; `.agent/memory.json` names them, src/config.ts) in a fixed order,
 * with its repository-relative path and a path that opens it, valid during the
 * call only. Returns the roots that are missing, a root under a missing folder
 * included. Any other problem, in the walk
 * or in `visit`, is SOURCE_INVALID naming the offending repository-relative
 * paths with a fixed `reason` (docs/decisions.md, "Name the offending file in
 * SOURCE_INVALID"). The walk goes on past an offending path so one error lists
 * them all; after the first, files are only read and decoded, not visited.
 *
 * On Linux the walk goes by file descriptor (docs/decisions.md, "Walk source
 * folders by file descriptor"): a root's first folder (`.agent` for the
 * default roots) is opened by path, and each folder and note below it, the
 * rest of the root's own path included, relative to its parent's descriptor, through
 * `/proc/self/fd/<parent>/<name>`, never following a symlink in the last part.
 * A parent folder swapped for a symlink mid-scan is then never followed, and is
 * named when its walk ends. At most one folder descriptor per depth is open.
 * Elsewhere, or without `/proc`, each path is resolved from the repository root
 * and only its last part is checked.
 */
export function walkSources(
  root: string,
  visit: (source: string, path: string) => void,
  options: WalkOptions = {},
  sources: readonly string[] = DEFAULT_SOURCES,
): string[] {
  const excluded = new Set(['.git', 'node_modules', 'dist', 'build', '.env']);
  const files: { path: string; reason: SourceProblem }[] = [];
  let fileCount = 0;
  const fail = (path: string, error: unknown) => {
    if (fileCount++ < SOURCE_INVALID_LIMIT) files.push({ path, reason: problemOf(error) });
  };
  const proc = 'proc' in options ? options.proc : PROC;
  let byDescriptor = false;
  function enter(at: string): Folder {
    if (!byDescriptor) {
      // Checked again right before listing: readdirSync follows a symlink, and an
      // earlier sibling's turn is time enough to swap this folder for one.
      checkDirectory(at);
      return { path: at, at };
    }
    const fd = openFolder(at);
    return { path: `${proc}/${fd}`, fd, at };
  }
  /**
   * Closes a folder opened by descriptor. Its path must still name a folder, or
   * nothing: one swapped for a symlink or a file during its walk is named,
   * though only the folder that was opened was read. One renamed or removed is
   * not, like one replaced by another real folder: the next scan reads the change.
   */
  function leave(folder: Folder, relative: string) {
    if (folder.fd === undefined) return;
    try {
      checkDirectory(folder.at);
    } catch (error) {
      if (!missing(error)) fail(relative, error);
    } finally {
      closeSync(folder.fd);
    }
  }
  function scan(relative: string, at: string) {
    let folder: Folder;
    try {
      folder = enter(at);
    } catch (error) {
      fail(relative, error);
      return;
    }
    try {
      list(relative, folder);
    } finally {
      leave(folder, relative);
    }
  }
  function list(relative: string, folder: Folder) {
    let entries;
    try {
      options.listing?.(relative);
      entries = readdirSync(folder.path, { withFileTypes: true });
    } catch (error) {
      fail(relative, error);
      return;
    }
    // Distinct names on disk list alike only when bytes that are not UTF-8 were
    // turned into U+FFFD: `a\xff.md` lists as `a\uFFFD.md`, like a real
    // `a\uFFFD.md` beside it. The entries cannot be told apart, so a repeated name
    // is `invalid_filename`, reported once and never visited: otherwise the
    // real file is visited twice and the other one silently skipped.
    // Duplicates are counted over every entry, not only notes and folders, on
    // purpose: a non-UTF-8 `.md` name must not resolve to a same-named FIFO or
    // other entry, so any collision is reported, even with a skipped entry.
    const counts = new Map<string, number>();
    for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
    const reported = new Set<string>();
    for (const entry of entries.sort((a, b) =>
      Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
    )) {
      if (excluded.has(entry.name) || entry.name.startsWith('.env.')) continue;
      const next = relative + '/' + entry.name;
      const path = folder.path + '/' + entry.name;
      const note = entry.isFile() && entry.name.endsWith('.md');
      if (!(note || entry.isDirectory() || entry.isSymbolicLink())) continue;
      if (counts.get(entry.name)! > 1) {
        if (!reported.has(entry.name)) fail(next, new SourceFailure('invalid_filename'));
        reported.add(entry.name);
      } else if (invalidName(path, entry.name)) fail(next, new SourceFailure('invalid_filename'));
      else if (entry.isSymbolicLink()) fail(next, new SourceFailure('symlink'));
      else if (entry.isDirectory()) scan(next, path);
      else {
        try {
          if (fileCount) decode(readSource(path, readBytes));
          else visit(next, path);
        } catch (error) {
          fail(next, error);
        }
      }
    }
  }
  // A missing root is reported, not skipped: prepare decides whether that would lose
  // documents. A root under a missing folder is missing too.
  const missingRoots: string[] = [];
  // Folders that failed on the way to a root: the roots below them are skipped.
  const failed: string[] = [];
  // The folders above the current root, outermost first, kept open for the
  // next root under the same folder (both default roots are under `.agent`).
  const above: { relative: string; folder: Folder }[] = [];
  let decided = false;
  /**
   * Opens a root's first folder (`.agent` for the default roots) by path; the
   * first one opened decides whether the walk goes by descriptor.
   */
  function openTop(relative: string): Folder {
    const path = join(root, relative);
    if (proc !== undefined && (byDescriptor || !decided)) {
      const fd = openFolder(path);
      if (byDescriptor || procResolves(proc, fd)) {
        decided = byDescriptor = true;
        return { path: `${proc}/${fd}`, fd, at: path };
      }
      closeSync(fd);
    }
    decided = true;
    // By path, as checked just now.
    checkDirectory(path);
    return { path, at: path };
  }
  const under = (path: string, folder: string) => path === folder || path.startsWith(folder + '/');
  for (const source of sources) {
    while (above.length && !source.startsWith(above.at(-1)!.relative + '/')) {
      const { folder, relative } = above.pop()!;
      leave(folder, relative);
    }
    if (failed.some((folder) => under(source, folder))) continue;
    const segments = source.split('/');
    let at = source;
    try {
      let parent = above.at(-1)?.folder;
      let present = true;
      for (let depth = above.length; depth < segments.length - 1; depth++) {
        at = segments.slice(0, depth + 1).join('/');
        const path = parent ? parent.path + '/' + segments[depth] : join(root, at);
        if (!presentDirectory(path)) {
          present = false;
          break;
        }
        parent = parent ? enter(path) : openTop(at);
        above.push({ relative: at, folder: parent });
      }
      at = source;
      const path = parent ? parent.path + '/' + segments.at(-1) : join(root, source);
      if (!present || !presentDirectory(path)) missingRoots.push(source);
      else if (parent) scan(source, path);
      else {
        const folder = openTop(source);
        try {
          list(source, folder);
        } finally {
          leave(folder, source);
        }
      }
    } catch (error) {
      fail(at, error);
      failed.push(at);
    }
  }
  while (above.length) {
    const { folder, relative } = above.pop()!;
    leave(folder, relative);
  }
  if (fileCount)
    throw new AppError('SOURCE_INVALID', { reason: files[0]!.reason, files, fileCount });
  return missingRoots;
}
/** How `walkSources` goes through the source folders. */
export type SourceWalk = 'descriptor' | 'path';
/**
 * The walk `walkSources` takes on this machine, for `status`: by descriptor when
 * `<proc>/<fd>` resolves a folder open as `fd` (here the repository root), else
 * by path. Only the descriptor walk refuses a parent folder swapped mid-scan.
 */
export function sourceWalk(root: string, proc = PROC): SourceWalk {
  if (proc === undefined) return 'path';
  let fd: number;
  try {
    fd = openSync(root, FOLDER);
  } catch {
    return 'path';
  }
  try {
    return procResolves(proc, fd) ? 'descriptor' : 'path';
  } finally {
    closeSync(fd);
  }
}
/** Whether `<proc>/<fd>` resolves to the folder open as `fd` (no `/proc` in a container). */
function procResolves(proc: string, fd: number): boolean {
  try {
    const open = fstatSync(fd, { bigint: true });
    const named = statSync(`${proc}/${fd}`, { bigint: true });
    return named.dev === open.dev && named.ino === open.ino;
  } catch {
    return false;
  }
}
/** A source as a snapshot stored it, with its passages and items in order. */
export type StoredSource = { document: SourceDocument; chunks: Chunk[]; items: Item[] };
export type ScanReuse = {
  /** Sources of the previous snapshot by path, reused while their `FileStat` matches. */
  previous: ReadonlyMap<string, StoredSource>;
  /** Times at or after this (nanoseconds since the epoch) are too recent to record. */
  racyAfter: bigint;
};
/** The default `racyAfter`: the wall clock now, less the racy window. */
export const racyAfterNow = () => BigInt(Date.now()) * 1_000_000n - RACY_WINDOW_NS;
export function scanSources(
  root: string,
  project: string,
  model = QWEN_MODEL,
  reuse: ScanReuse = { previous: new Map(), racyAfter: racyAfterNow() },
  roots: readonly string[] = DEFAULT_SOURCES,
  /** Called with each file's bytes as read, before it is chunked (src/index-cache.ts). */
  observe?: (source: string, bytes: Uint8Array) => void,
): {
  documents: number;
  sources: SourceDocument[];
  chunks: Chunk[];
  items: Item[];
  missing: string[];
  /** Documents taken from `reuse.previous` without reading them. */
  unchanged: number;
} {
  const sources: SourceDocument[] = [];
  const chunks: Chunk[] = [];
  const items: Item[] = [];
  let reused = 0;
  const missingRoots = walkSources(
    root,
    (source, path) => {
      const stored = reuse.previous.get(source);
      if (stored && unchanged(path, stored.document.stat)) {
        sources.push(stored.document);
        chunks.push(...stored.chunks);
        items.push(...stored.items);
        reused++;
        return;
      }
      const { bytes, stat, stable } = readSource(path, readBytesWithStat);
      observe?.(source, bytes);
      const parsed = chunkSource(project, source, decode(bytes), model);
      // Any doubt leaves the stat out, and the next scan reads the file again.
      if (stable && stat.mtimeNs < reuse.racyAfter && stat.ctimeNs < reuse.racyAfter)
        parsed.document.stat = fileStat(stat);
      sources.push(parsed.document);
      chunks.push(...parsed.chunks);
      for (const chunk of parsed.chunks) items.push(...chunkItems(project, chunk, model));
    },
    {},
    roots,
  );
  return {
    documents: sources.length,
    sources,
    chunks,
    items,
    missing: missingRoots,
    unchanged: reused,
  };
}
/**
 * The `sourceHash` each indexed Markdown file would get now, by path: no
 * chunking. A file whose `FileStat` still matches one of `indexed` is not read.
 */
export function sourceHashes(
  root: string,
  indexed: readonly SourceDocument[] = [],
  sources: readonly string[] = DEFAULT_SOURCES,
): Map<string, string> {
  const known = new Map(indexed.map((document) => [document.source, document]));
  const hashes = new Map<string, string>();
  walkSources(
    root,
    (source, path) => {
      const stored = known.get(source);
      if (stored && unchanged(path, stored.stat)) {
        hashes.set(source, stored.sourceHash);
        return;
      }
      const text = decode(readSource(path, readBytes));
      hashes.set(source, 'sha256:' + sha256(text.replace(/\r\n?/g, '\n')));
    },
    {},
    sources,
  );
  return hashes;
}
