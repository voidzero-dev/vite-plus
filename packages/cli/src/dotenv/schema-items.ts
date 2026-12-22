// The items of a `.env.schema`, read and edited as lines of text. An edit keeps
// every line that it does not name, comments and blank lines included.

/** The lines of one item. */
interface SchemaItem {
  key: string;
  /** The first of the comment lines directly above the item, or `line` without one. */
  first: number;
  /** The line with the key. */
  line: number;
  /** The last line of the value. A quoted value can span lines. */
  last: number;
}

interface SchemaLines {
  lines: Array<string>;
  items: Array<SchemaItem>;
}

const ITEM = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][\w.-]*)[ \t]*=[ \t]*/;
const COMMENT = /^[ \t]*#/;
/** A line such as `# ---`, which separates the comments above it from an item below. */
const DIVIDER = /^[ \t]*#[ \t]*[-=*#]{3,}/;
const OPEN_QUOTE = /^(?:"""|```|["'`])/;

/** Whether `text` has the end of a value in `quote`. A quote after `\` does not end it. */
function closesQuote(text: string, quote: string): boolean {
  return text.replaceAll(/\\./g, '').includes(quote);
}

function readLines(schema: string): SchemaLines {
  const lines = schema.split('\n');
  const items: Array<SchemaItem> = [];
  let first: number | undefined;
  let open: { item: SchemaItem; quote: string } | undefined;
  for (const [index, line] of lines.entries()) {
    if (open !== undefined) {
      open.item.last = index;
      if (closesQuote(line, open.quote)) {
        open = undefined;
      }
      continue;
    }
    if (COMMENT.test(line) && !DIVIDER.test(line)) {
      first ??= index;
      continue;
    }
    const match = ITEM.exec(line);
    if (match !== null) {
      const [start, key] = match;
      const item = { key, first: first ?? index, line: index, last: index };
      items.push(item);
      const value = line.slice(start.length);
      const quote = OPEN_QUOTE.exec(value)?.[0];
      if (quote !== undefined && !closesQuote(value.slice(quote.length), quote)) {
        open = { item, quote };
      }
    }
    first = undefined;
  }
  return { lines, items };
}

/** The names of the items in `schema`. */
export function itemNames(schema: string): Array<string> {
  return readLines(schema).items.map((item) => item.key);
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

/** The decorators in the comments above an item. */
export interface ItemDecorators {
  has: (name: string) => boolean;
  /** The value of a decorator, as the schema has it. */
  value: (name: string) => string | undefined;
}

/** The decorators above each item in `schema`, by key. */
export function itemDecorators(schema: string): ReadonlyMap<string, ItemDecorators> {
  const { lines, items } = readLines(schema);
  return new Map(
    items.map(({ key, first, line }) => {
      const comments = lines.slice(first, line).join('\n');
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
  /** Whether the item loses its value. */
  clear?: boolean;
  /** Whether a blank line goes above the item and its comments. */
  separate?: boolean;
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

/** `schema` with the `edits`, by key. `drop` removes an item with its comments. */
export function editItems(schema: string, edits: ReadonlyMap<string, ItemEdit | 'drop'>): string {
  const { lines, items } = readLines(schema);
  const edited: Array<string> = [];
  let next = 0;
  for (const { key, first, line, last } of items) {
    edited.push(...lines.slice(next, first));
    next = last + 1;
    const edit = edits.get(key) ?? {};
    if (edit === 'drop') {
      // The blank lines above and below the item would become two.
      next += edited.at(-1) === '' && lines[next] === '' ? 1 : 0;
      continue;
    }
    const { remove = [], add = [] } = edit;
    if (edit.separate && edited.length > 0 && edited.at(-1) !== '') {
      edited.push('');
    }
    edited.push(
      ...withoutDecorators(lines.slice(first, line), remove),
      ...(add.length > 0 ? [`# ${add.join(' ')}`] : []),
      ...(edit.clear ? [`${key}=`] : lines.slice(line, last + 1)),
    );
  }
  return [...edited, ...lines.slice(next)].join('\n');
}
