import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '@/src/errors';
import { directory, missing, readBytes } from '@/src/files';
import { budgetFor, QWEN_MODEL } from '@/src/token-budget';

export const CHUNKER = 'markdown-lossless-v3';
const SOURCE_ROOTS = ['.agent/knowledge', '.agent/decisions'] as const;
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
};
export function formattedInput(
  project: string,
  chunk: Pick<Chunk, 'source' | 'headings' | 'text'>,
  model = QWEN_MODEL,
): string {
  return budgetFor(model).context(project, chunk.source, chunk.headings) + chunk.text;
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
  let frontmatter = 0;
  if (/^---[ \t]*$/.test(lines[0] ?? '') && lines[1]?.trim()) {
    for (let i = 1; i < lines.length; i++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!)) {
        frontmatter = i + 1;
        break;
      }
      if (!/^(?:[ \t]|$|#|-(?:[ \t]|$)|[^\s#:][^:]*:(?:[ \t]|$))/.test(lines[i]!)) break;
    }
  }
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
export function scanSources(
  root: string,
  project: string,
  model = QWEN_MODEL,
): { documents: number; sources: SourceDocument[]; chunks: Chunk[]; missing: string[] } {
  const sources: SourceDocument[] = [];
  const chunks: Chunk[] = [];
  const excluded = new Set(['.git', 'node_modules', 'dist', 'build', '.env']);
  function scan(relative: string) {
    const path = join(root, relative);
    directory(path);
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) =>
      Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
    )) {
      if (excluded.has(entry.name) || entry.name.startsWith('.env.')) continue;
      const next = relative + '/' + entry.name;
      if (entry.isSymbolicLink()) throw new AppError('SOURCE_INVALID');
      if (entry.isDirectory()) scan(next);
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          readBytes(join(root, next)),
        );
        const parsed = chunkSource(project, next, text, model);
        sources.push(parsed.document);
        chunks.push(...parsed.chunks);
      }
    }
  }
  // A missing root is reported, not skipped: prepare decides whether that would lose documents.
  const missingRoots: string[] = [];
  try {
    directory(join(root, '.agent'));
    for (const relative of SOURCE_ROOTS) {
      try {
        directory(join(root, relative));
      } catch (error) {
        if (!missing(error)) throw error;
        missingRoots.push(relative);
        continue;
      }
      scan(relative);
    }
    return { documents: sources.length, sources, chunks, missing: missingRoots };
  } catch {
    throw new AppError('SOURCE_INVALID');
  }
}
