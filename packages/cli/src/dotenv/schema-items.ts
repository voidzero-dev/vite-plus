// The items of a `.env.schema`, read and edited as lines of text. An edit keeps
// every line that it does not name, comments and blank lines included.

/** The lines of one item. */
interface SchemaItem {
  key: string;
  /** The first of the comment lines directly above the item, or `line` without one. */
  first: number;
  /** The line with the key. */
  line: number;
  value: string;
  /** The last line of the value. */
  last: number;
  /** The text behind the value on that line, such as ` # A comment`. */
  rest: string;
}

interface SchemaLines {
  lines: Array<string>;
  items: Array<SchemaItem>;
}

const ITEM = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][\w.-]*)[ \t]*=/;
const COMMENT = /^[ \t]*#/;
/** A line such as `# ---`, which separates the comments above it from an item below. */
const DIVIDER = /^[ \t]*#[ \t]*[-=*#]{3,}/;
/** A quoted value. A quote after `\` does not end it. */
const QUOTED = /^[ \t]*("""|```|["'`])(?:\\[\s\S]|(?!\1)[\s\S])*(?:\1|$)/;
/** The start of a call, an object, or a list. */
const OPEN_BRACKET = /^[ \t]*(?:[A-Za-z_]\w*\(|[[{])/;
/** A line without the comment at its end. As in varlock, each `#` starts one. */
const PLAIN = /^[^#\r\n]*?(?=[ \t]*(?:#|$))/m;
const ONLY_COMMENT = /^[ \t]*(?:#.*)?(?:\r?\n|$)/;
/**
 * A bracket, or a text in which brackets do not count: a quoted value or a comment. Only one
 * part of the expression takes a `\`. With two, an open quote before many of them takes
 * exponential time.
 */
const BRACKETS = /[()[\]{}]|(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1|(?<=\s)#.*/g;

/** The offset of the bracket that closes the one at `open`, or `undefined` without one. */
export function closingBracket(text: string, open: number): number | undefined {
  let depth = 0;
  for (const { 0: token, index } of text.slice(open).matchAll(BRACKETS)) {
    if ('([{'.includes(token)) {
      depth++;
    } else if (')]}'.includes(token) && --depth === 0) {
      return open + index;
    }
  }
  return undefined;
}

/**
 * The value in `text`, which starts behind the `=` of an item. As in varlock,
 * a quoted value, a call, an object, and a list can span lines.
 */
function valueAt(text: string): string {
  const quoted = QUOTED.exec(text)?.[0];
  if (quoted !== undefined) {
    return quoted;
  }
  const open = OPEN_BRACKET.exec(text)?.[0];
  const close = open === undefined ? undefined : closingBracket(text, open.length - 1);
  if (close !== undefined && ONLY_COMMENT.test(text.slice(close + 1))) {
    return text.slice(0, close + 1);
  }
  return PLAIN.exec(text)?.[0] ?? '';
}

function readLines(schema: string): SchemaLines {
  const lines = schema.split('\n');
  const items: Array<SchemaItem> = [];
  let first: number | undefined;
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    const start = offset;
    offset += line.length + 1;
    if (index <= (items.at(-1)?.last ?? -1)) {
      continue;
    }
    if (COMMENT.test(line) && !DIVIDER.test(line)) {
      first ??= index;
      continue;
    }
    const match = ITEM.exec(line);
    if (match !== null) {
      const text = schema.slice(start + match[0].length);
      const value = valueAt(text);
      items.push({
        key: match[1],
        first: first ?? index,
        line: index,
        value,
        last: index + value.split('\n').length - 1,
        rest: text.slice(value.length).split('\n', 1)[0],
      });
    }
    first = undefined;
  }
  return { lines, items };
}

/** The names of the items in `schema`. */
export function itemNames(schema: string): Array<string> {
  return readLines(schema).items.map((item) => item.key);
}

/** The text behind the `=` of each item in `schema`, with its quotes. `''` for none. */
export function itemValues(schema: string): ReadonlyMap<string, string> {
  return new Map(readLines(schema).items.map(({ key, value }) => [key, value.trim()]));
}

/** What a text behind the `=` of an item means. */
export interface ItemValue {
  /** The value without its quotes, `''` for none. */
  text: string;
  /** Whether varlock computes the value from references, commands, or calls in the text. */
  isComputed: boolean;
}

/**
 * A reference: `$NAME`, `${NAME}`, or `${NAME:-text}`. A `\` before it makes it a
 * text, as does another end of the braces. A match has no `text`, which can have
 * references too.
 */
const REFERENCE = /(?<!\\)\$(?:([A-Za-z_]\w*)|\{([A-Za-z_][\w.]*)(?=(?::?-[^}]+)?\}))/g;
/** A reference in a call, such as `ref(NAME)` in `fallback(ref(NAME), 1)`. */
const REFERENCE_IN_CALL = new RegExp(
  String.raw`${REFERENCE.source}|\bref\(\s*["']?([A-Za-z_]\w*)`,
  'g',
);
/** The start of a command, such as `$(openssl rand -hex 32)`. */
const COMMAND = /(?<!\\)\$\(/;

/** Whether `text` is one call, such as `exec("op read x")`. */
export function isCall(text: string): boolean {
  const start = /^(?:\$|[A-Za-z_]\w*)(?=\()/.exec(text)?.[0];
  return start !== undefined && closingBracket(text, start.length) === text.length - 1;
}

/** Whether `text`, which is not in single quotes, has a reference or a command. */
function hasExpansion(text: string): boolean {
  const command = COMMAND.exec(text);
  return (
    text.search(REFERENCE) !== -1 ||
    (command !== null && closingBracket(text, command.index + 1) !== undefined)
  );
}

/** Read a value of `itemValues` as varlock does: without the quotes, and without the `\` before a character. */
export function readValue(raw: string): ItemValue {
  const quote = QUOTED.exec(raw)?.[1] ?? '';
  const inner = raw.slice(quote.length, raw.length - quote.length);
  const text = quote === '' ? inner : inner.replaceAll(`\\${quote[0]}`, quote[0]);
  if (quote === "'") {
    return { text, isComputed: false };
  }
  const withDollars = text.replaceAll(String.raw`\$`, '$');
  return {
    text:
      quote === '"' || quote === '`' ? withDollars.replaceAll(String.raw`\n`, '\n') : withDollars,
    isComputed: hasExpansion(text) || (quote === '' && isCall(text)),
  };
}

/** The names that `text` refers to, a text with calls such as `fallback($A, ref(B))`. */
export function referencesInCalls(text: string): Array<string> {
  return Array.from(
    text.matchAll(REFERENCE_IN_CALL),
    ([, name, inBraces, argument]) => name ?? inBraces ?? argument,
  );
}

/** The names that the value `value` of an item refers to. A text in single quotes has none. */
export function references(value: string): Array<string> {
  if (value.startsWith("'")) {
    return [];
  }
  return isCall(value)
    ? referencesInCalls(value)
    : Array.from(value.matchAll(REFERENCE), ([, name, inBraces]) => name ?? inBraces);
}

/**
 * A decorator with its value, such as `@type=port`, `@type=enum(a, b)`, or
 * `@example="a b"`, and the spaces after it. varlock reads decorators only in a
 * comment that starts with one.
 */
function decoratorPattern(name: string): RegExp {
  const value = String.raw`"(?:\\.|[^"\\])*"|'[^']*'|\{[^}]*\}|[^\s"'({]+(?:\([^)]*\))?`;
  return new RegExp(
    String.raw`(?<=^[ \t]*#[ \t]*(?:@.*[ \t])?)@${name}(?:=(${value}))?(?:[ \t]+|$)`,
    'm',
  );
}

/** The decorators of an item: in the comments above it, or in the one behind its value. */
export interface ItemDecorators {
  has: (name: string) => boolean;
  /** The value of a decorator, as the schema has it. */
  value: (name: string) => string | undefined;
}

/** The decorators of each item in `schema`, by key. */
export function itemDecorators(schema: string): ReadonlyMap<string, ItemDecorators> {
  const { lines, items } = readLines(schema);
  return new Map(
    items.map(({ key, first, line, rest }) => {
      const comments = [...lines.slice(first, line), rest].join('\n');
      return [
        key,
        {
          has: (name) => decoratorPattern(name).test(comments),
          value: (name) => decoratorPattern(name).exec(comments)?.[1],
        },
      ];
    }),
  );
}

/** What to change on one item. */
export interface ItemEdit {
  /** The names of the decorators above the item to remove. */
  remove?: ReadonlyArray<string>;
  /** The decorators to add on the line above the item, such as `@public`. */
  add?: ReadonlyArray<string>;
  /** The new text behind the `=`, `''` for none. A comment behind the value stays. */
  value?: string;
}

/** The comment lines `comments` without the decorators `names`, and without the lines that this empties. */
function withoutDecorators(
  comments: ReadonlyArray<string>,
  names: ReadonlyArray<string>,
): Array<string> {
  return comments.flatMap((comment) => {
    let line = comment;
    for (const name of names) {
      line = line.replace(decoratorPattern(name), '');
    }
    if (line === comment) {
      return [comment];
    }
    return line.trim() === '#' ? [] : [line.trimEnd()];
  });
}

/** `schema` with the `edits`, by key. */
export function editItems(schema: string, edits: ReadonlyMap<string, ItemEdit>): string {
  const { lines, items } = readLines(schema);
  const edited: Array<string> = [];
  let next = 0;
  for (const { key, first, line, last, rest } of items) {
    edited.push(...lines.slice(next, first));
    next = last + 1;
    const { remove = [], add = [], value } = edits.get(key) ?? {};
    // In `KEY=a#b`, the `#b` is a comment for varlock, and a part of the value for its author.
    const comment = rest.startsWith('#') ? '' : rest;
    edited.push(
      ...withoutDecorators(lines.slice(first, line), remove),
      ...(add.length > 0 ? [`# ${add.join(' ')}`] : []),
      ...(value === undefined ? lines.slice(line, last + 1) : [`${key}=${value}${comment}`]),
    );
  }
  return [...edited, ...lines.slice(next)].join('\n');
}
