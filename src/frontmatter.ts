/**
 * Read-only metadata from a note's leading YAML frontmatter (roadmap M3). It is
 * informational: search and get return it with each passage, and nothing ranks,
 * filters or hides on it.
 *
 * Only the flat subset that knowledge and decision conventions use is read:
 * `key: scalar`, and `key:` with a list of scalars (block `- item` lines or a
 * flow `[a, b]`). A scalar is a plain, single-quoted or double-quoted string
 * on one line; plain `true`/`false` and plain decimal numbers keep their type,
 * and everything else, dates included, stays a string. A key whose value is
 * anything else (a nested mapping or list, a block or multi-line scalar, a
 * null, an anchor, an alias or a tag) is dropped: tags are never resolved, so
 * nothing in a note runs. Frontmatter that is not a flat YAML mapping (a
 * duplicate key, an unterminated quote or flow list, a line outside any key)
 * yields no metadata at all. Neither ever fails `prepare`.
 */
export type Scalar = string | number | boolean;
/**
 * Part of `SCANNER` (store.ts): stored metadata of an unchanged file is reused
 * only by the same parser. Any change to what `parseFrontmatter` returns must
 * bump it, so that every file is read again once.
 */
export const FRONTMATTER = 'frontmatter-v1';
export type Metadata = Record<string, Scalar | Scalar[]>;

/** Bounds, so that metadata stays a small addition to every result. */
export const METADATA_LIMITS = {
  /** Keys kept, in file order; later keys are dropped. */
  keys: 16,
  /** Code points of a key; a longer key is dropped. */
  keyLength: 64,
  /** Code points of a string value; a longer value drops its key. */
  valueLength: 200,
  /** Items of a list; a longer list drops its key. */
  items: 16,
  /** Code points of a string list item; a longer item drops its key. */
  itemLength: 64,
  /** Length of the whole object as JSON; a key that would pass it is dropped. */
  json: 2048,
} as const;

const KEY = /^[\p{L}\p{N}_][\p{L}\p{N}_ ./-]*$/u;
// oxlint-disable-next-line no-control-regex -- Values with control characters are dropped.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const INTEGER = /^-?(?:0|[1-9]\d*)$/;
const DECIMAL = /^-?(?:0|[1-9]\d*)\.\d+$/;
const BOOLEAN = new Map([
  ['true', true],
  ['True', true],
  ['TRUE', true],
  ['false', false],
  ['False', false],
  ['FALSE', false],
]);
const NULL = new Set(['', '~', 'null', 'Null', 'NULL']);
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', ' ': ' ' };

/** Thrown inside the parser for frontmatter that is not a flat mapping; never escapes. */
class Invalid extends Error {}
/** A value outside the subset: its key is dropped, the rest is kept. */
const DROP = Symbol('drop');
type Parsed = Scalar | Scalar[] | typeof DROP;

/** At most `limit` code points, and no control characters. */
function short(text: string, limit: number): boolean {
  if (CONTROL.test(text) || !text.isWellFormed()) return false;
  let count = 0;
  for (const _ of text) if (++count > limit) return false;
  return true;
}

/** The text before a ` #` comment, trimmed; for text outside quotes. */
const uncomment = (text: string) => text.replace(/(?:^|[ \t])#.*$/, '').trim();

/**
 * The quoted scalar that starts `text`, and the rest of the line after its
 * closing quote. An unterminated quote is invalid.
 */
function quoted(text: string): { value: string | typeof DROP; rest: string } {
  const quote = text[0]!;
  let value = '';
  let dropped = false;
  for (let i = 1; i < text.length; i++) {
    const char = text[i]!;
    if (quote === "'") {
      if (char !== "'") value += char;
      else if (text[i + 1] === "'") {
        value += "'";
        i++;
      } else return { value, rest: text.slice(i + 1) };
    } else if (char === '"') return { value: dropped ? DROP : value, rest: text.slice(i + 1) };
    else if (char !== '\\') value += char;
    else {
      const next = text[++i];
      if (next === undefined) break;
      const unicode = /^u([0-9a-fA-F]{4})/.exec(text.slice(i));
      if (Object.hasOwn(ESCAPES, next)) value += ESCAPES[next];
      else if (unicode) {
        value += String.fromCharCode(parseInt(unicode[1]!, 16));
        i += 4;
      }
      // Other escapes, such as `\n` and `\t`, are control characters: the key is dropped.
      else dropped = true;
    }
  }
  throw new Invalid();
}

/** A plain scalar: booleans and decimal numbers keep their type. */
function plain(text: string): Scalar | typeof DROP {
  if (NULL.has(text)) return DROP;
  // Indicators of other node kinds (anchors, aliases, tags, block scalars,
  // collections, reserved characters) and `: ` inside a plain scalar.
  if (/^[&*!|>[\]{}@`%,?]/.test(text) || /^-(?:[ \t]|$)/.test(text) || /:(?:[ \t]|$)/.test(text))
    return DROP;
  const boolean = BOOLEAN.get(text);
  if (boolean !== undefined) return boolean;
  const number = Number(text);
  if (INTEGER.test(text) && Number.isSafeInteger(number)) return number;
  if (DECIMAL.test(text) && Number.isFinite(number)) return number;
  return text;
}

/** One scalar that fills the rest of a line (after `key:` or `- `). */
function scalar(text: string): Scalar | typeof DROP {
  if (text[0] !== '"' && text[0] !== "'") return plain(uncomment(text));
  const { value, rest } = quoted(text);
  if (uncomment(rest)) throw new Invalid();
  return value;
}

/** A flow list `[a, "b", 3]` of scalars. A nested collection drops the key. */
function flowList(text: string): Parsed {
  const values: Scalar[] = [];
  let dropped = false;
  let i = 1;
  const space = () => {
    while (text[i] === ' ' || text[i] === '\t') i++;
  };
  space();
  if (text[i] === ']') i++;
  else
    for (;;) {
      space();
      let item: Scalar | typeof DROP;
      if (text[i] === '"' || text[i] === "'") {
        const parsed = quoted(text.slice(i));
        item = parsed.value;
        i = text.length - parsed.rest.length;
      } else {
        const start = i;
        while (i < text.length && !/[,[\]{}]/.test(text[i]!)) i++;
        if (text[i] === '[' || text[i] === '{') return DROP;
        item = plain(text.slice(start, i).trim());
      }
      if (item === DROP) dropped = true;
      else values.push(item);
      space();
      if (text[i] === ',') {
        i++;
        space();
        // A trailing comma is allowed.
        if (text[i] !== ']') continue;
      }
      if (text[i] !== ']') throw new Invalid();
      i++;
      break;
    }
  if (uncomment(text.slice(i))) throw new Invalid();
  return dropped ? DROP : values;
}

/** The value of a key: the rest of its line and the lines that belong to it. */
function valueOf(rest: string, body: string[]): Parsed {
  const lines = body.filter((line) => line.trim() && !/^[ \t]*#/.test(line));
  const inline = rest.trim();
  if (inline && inline[0] !== '#') {
    // A multi-line or block scalar, or a nested node.
    if (lines.length) return DROP;
    return inline[0] === '[' ? flowList(inline) : scalar(inline);
  }
  if (!lines.length) return DROP; // A null.
  const indent = /^[ \t]*/.exec(lines[0]!)![0];
  const values: Scalar[] = [];
  let dropped = false;
  for (const line of lines) {
    const item = /^([ \t]*)-(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    // A nested mapping, or an item's continuation line: not a list of scalars.
    if (!item || item[1] !== indent) return DROP;
    const parsed = item[2] === undefined ? DROP : scalar(item[2]);
    if (parsed === DROP) dropped = true;
    else values.push(parsed);
  }
  return dropped ? DROP : values;
}

const isScalar = (item: unknown): item is Scalar =>
  typeof item === 'string' ||
  typeof item === 'boolean' ||
  (typeof item === 'number' && Number.isFinite(item));

/** Whether a key and its value are within `METADATA_LIMITS`, the key count aside. */
function bounded(key: string, entry: unknown): boolean {
  if (key === '__proto__' || !KEY.test(key) || !short(key, METADATA_LIMITS.keyLength)) return false;
  if (typeof entry === 'string') return short(entry, METADATA_LIMITS.valueLength);
  if (!Array.isArray(entry)) return isScalar(entry);
  return (
    entry.length > 0 &&
    entry.length <= METADATA_LIMITS.items &&
    entry.every(
      (item) =>
        isScalar(item) && (typeof item !== 'string' || short(item, METADATA_LIMITS.itemLength)),
    )
  );
}

/**
 * The metadata of a frontmatter block, given its lines between the opening
 * `---` and the closing delimiter; undefined when there is none to return.
 */
export function parseFrontmatter(lines: readonly string[]): Metadata | undefined {
  const entries: [string, Scalar | Scalar[]][] = [];
  const seen = new Set<string>();
  let size = '{}'.length;
  try {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line.trim() || line[0] === '#') continue;
      const entry = /^([^\s#:][^:]*?)[ \t]*:(?:[ \t]+(.*))?$/.exec(line);
      // A list item or an indented line outside any key: not a flat mapping.
      if (!entry || /^-(?:[ \t]|$)/.test(line)) throw new Invalid();
      const key = entry[1]!;
      if (seen.has(key)) throw new Invalid();
      seen.add(key);
      let end = i + 1;
      while (end < lines.length && /^(?:[ \t]|-(?:[ \t]|$)|#|$)/.test(lines[end]!)) end++;
      const parsed = valueOf(entry[2] ?? '', lines.slice(i + 1, end));
      i = end - 1;
      if (parsed === DROP || entries.length >= METADATA_LIMITS.keys || !bounded(key, parsed))
        continue;
      const added =
        (entries.length ? 1 : 0) + JSON.stringify(key).length + 1 + JSON.stringify(parsed).length;
      if (size + added > METADATA_LIMITS.json) continue;
      size += added;
      entries.push([key, parsed]);
    }
  } catch (error) {
    if (error instanceof Invalid) return undefined;
    throw error;
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Whether a stored value is metadata as `parseFrontmatter` returns it. */
export function validMetadata(value: unknown): value is Metadata {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length > 0 &&
    keys.length <= METADATA_LIMITS.keys &&
    JSON.stringify(value).length <= METADATA_LIMITS.json &&
    keys.every((key) => bounded(key, (value as Record<string, unknown>)[key]))
  );
}
