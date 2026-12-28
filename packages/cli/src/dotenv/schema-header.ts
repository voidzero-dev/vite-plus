// Text helpers for the `.env.schema` header: the comment blocks with the root
// decorators before the first item.

import { closingBracket, referencesInCalls } from './schema-items.ts';

// An env-spec divider, such as `# ---` or `# ======`.
const DIVIDER_LINE = /^#[ \t]*[-=*#]{3,}/;
const BLANK_LINE = /^[ \t]*\r?$/;
/** A line with a space before the `#` can only be a part of a call of several lines. */
const COMMENT_LINE = /^[ \t]*#/;
/** The `#` at the start of each line of a call, which is not a comment there. */
const LINE_MARK = /(?<=\n[ \t]*)#/g;

/**
 * The header as env-spec finds it: the comment blocks before the first item. The
 * comment lines directly above an item document that item, so they are not part
 * of the header.
 */
function schemaHeader(schema: string): string {
  const lines = schema.split('\n');
  const item = lines.findIndex((line) => !COMMENT_LINE.test(line) && !BLANK_LINE.test(line));
  if (item === -1) {
    return schema;
  }
  const last = lines
    .slice(0, item)
    .findLastIndex((line) => BLANK_LINE.test(line) || DIVIDER_LINE.test(line));
  return lines.slice(0, last + 1).join('\n');
}

/** A quoted text. A quote in a bare text is a part of it, as in `./it's/`. */
const QUOTED = String.raw`(?<![^\s,=([{])(["'\`])(?:\\[\s\S]|(?!\1)[^\\])*\1`;
/**
 * A quoted text, in which a `#` does not count, or a comment. `#name` is a tag, and a tab
 * does not end a bare text, so `false\t# note` is one text for varlock.
 */
const TEXT_OR_COMMENT = new RegExp(
  String.raw`${QUOTED}|(?<=(?:^|[^\S\t]|[,("'\`)\]}])\t*)#(?![A-Za-z\d]).*`,
  'g',
);
/** A quoted text, or what can start or end an argument. */
const TEXT_OR_LIMIT = new RegExp(String.raw`${QUOTED}|[,()[\]{}]`, 'g');

/** The offset of the `)` that closes the argument list that starts at `start`. */
function argumentsEnd(header: string, start: number): number | undefined {
  const text = header.slice(start).replaceAll(LINE_MARK, ' ');
  const plain = text
    .replaceAll(TEXT_OR_COMMENT, (token) => ' '.repeat(token.length))
    .replaceAll(/["'`#]/g, '_');
  const length = closingBracket(`(${plain}`, 0);
  return length === undefined ? undefined : start + length - 1;
}

/** A decorator in the header. */
interface Decorator {
  /** The name without the `@`. */
  name: string;
  /** The text behind the name, such as `=false` or `(path=env.d.ts)`. `''` without a value. */
  value: string;
  /** The offsets of the decorator in the header. */
  start: number;
  end: number;
}

/** The start of a comment whose text starts with `@`. */
const DECORATOR_LINE = /^#[ \t]*(?=@)/gm;
/** The text before the next decorator on the line, and its name. A ` #` starts a comment. */
const NEXT_DECORATOR = /(?!#)(?:[^@#\n]|(?<=[^\s#])[@#])*(?<=[ \t]|^#)@([A-Za-z][^\s=()#@]*)/my;
/** The start of a value: a quoted text, the name of a function, or a bare text. */
const VALUE_START = /=(?:(["'`])(?:\\.|(?!\1)[^\\\n])*\1|[$\w]*)/y;
const BARE_TEXT = /[^\s#]*/y;

/** The offset where the match of the sticky `pattern` at `start` ends. */
function endOfMatch(pattern: RegExp, text: string, start: number): number {
  pattern.lastIndex = start;
  return start + (pattern.exec(text)?.[0].length ?? 0);
}

/** The offset where the value of a decorator ends, whose name ends at `start`. */
function valueEnd(header: string, start: number): number {
  const end = endOfMatch(VALUE_START, header, start);
  if (/["'`]/.test(header.charAt(start + 1)) && end > start + 1) {
    return end;
  }
  // A list or an object has no name before it, and a call always has one.
  const isOpen = end === start + 1 ? /[[{]/ : /\(/;
  const close = isOpen.test(header.charAt(end)) ? argumentsEnd(header, end + 1) : undefined;
  if (close !== undefined) {
    return close + 1;
  }
  return end === start ? end : endOfMatch(BARE_TEXT, header, end);
}

/** The next decorator behind `offset`, on the same line. */
function nextDecorator(header: string, offset: number): Decorator | undefined {
  NEXT_DECORATOR.lastIndex = offset;
  const name = NEXT_DECORATOR.exec(header)?.[1];
  if (name === undefined) {
    return undefined;
  }
  const nameEnd = NEXT_DECORATOR.lastIndex;
  const end = valueEnd(header, nameEnd);
  return { name, value: header.slice(nameEnd, end), start: nameEnd - name.length - 1, end };
}

/**
 * The decorators in `header`, in order. As in varlock, they are in a comment whose text
 * starts with one, also behind other text, and behind a call that spans lines, such as
 * `# ) @currentEnv=$APP_ENV`. Every other comment is text, such as
 * `# Add @currentEnv=$APP_ENV here`, or a decorator that is commented out
 * (`# # @currentEnv=$APP_ENV`), and so is what follows ` #` on a decorator line.
 */
function readDecorators(header: string): Array<Decorator> {
  const decorators: Array<Decorator> = [];
  let end = 0;
  for (const { 0: mark, index } of header.matchAll(DECORATOR_LINE)) {
    // A line in a call that starts above has arguments.
    let decorator = index < end ? undefined : nextDecorator(header, index + mark.length);
    while (decorator !== undefined) {
      decorators.push(decorator);
      ({ end } = decorator);
      decorator = nextDecorator(header, end);
    }
  }
  return decorators;
}

/** The decorators in the header of `schema`. */
function decoratorsOf(schema: string): Array<Decorator> {
  return readDecorators(schemaHeader(schema));
}

/** `target` as an argument of a decorator, in quotes when varlock needs them. */
function pathArgument(target: string): string {
  if (/^[\w./@+-]+$/.test(target)) {
    return target;
  }
  return target.includes("'") ? `"${target}"` : `'${target}'`;
}

/** The root decorator that writes the types of `ENV` to `file`. */
export function typesDecorator(file: string): string {
  return `@generateTsTypes(path=${pathArgument(file)}, importMetaEnv=none)`;
}

/** The root decorator that loads the schema and the env files in `directory`, a relative path. */
export function importDecorator(directory: string): string {
  const target = /^\.\.?(?:\/|$)/.test(directory) ? directory : `./${directory}`;
  return `@import(${pathArgument(`${target}/`)})`;
}

/**
 * The header of a new schema, with the root decorators for a Vite project:
 *
 * - Only the variables with `publicPrefix`, which the client code reads, are
 *   public by default, as in Vite. In a project without a client app, each item
 *   is public and dynamic by default: a build would otherwise put the values of
 *   the build machine into server code.
 * - `importMetaEnv=none`, because Vite puts only the variables with that prefix
 *   on `import.meta.env`, and `vite/client` types them.
 */
export function viteSchemaHeader(
  typesFiles: ReadonlyArray<string>,
  publicPrefix: string | undefined,
): string {
  const defaults =
    publicPrefix === undefined
      ? '@defaultSensitive=false @defaultDynamic=true'
      : `@defaultSensitive=inferFromPrefix('${publicPrefix}')`;
  return `# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer ${defaults}
${typesFiles.map((file) => `# ${typesDecorator(file)}\n`).join('')}# ----------
`;
}

/** The arguments of a call, each as the text in the schema. */
interface CallArguments {
  /** Those without a name. */
  values: Array<string>;
  /** Those with one. As in varlock, the last one of two with the same name counts. */
  options: Map<string, string>;
}

/** The entries of the list `text`, which can have quoted texts, calls, and lists in them. */
function listEntries(text: string): Array<string> {
  const entries: Array<string> = [];
  let depth = 0;
  let start = 0;
  for (const { 0: token, index } of text.matchAll(TEXT_OR_LIMIT)) {
    if ('([{'.includes(token)) {
      depth++;
    } else if (')]}'.includes(token)) {
      depth--;
    } else if (token === ',' && depth === 0) {
      entries.push(text.slice(start, index));
      start = index + 1;
    }
  }
  entries.push(text.slice(start));
  return entries.flatMap((entry) => entry.trim() || []);
}

/**
 * The arguments of the call in the `value` of a decorator, without the `#` at the start of
 * each line and without comments, such as an option that the user turned off.
 */
function callArguments(value: string): CallArguments {
  const list = value.slice(1, -1).replaceAll(LINE_MARK, ' ');
  const text = list.replaceAll(TEXT_OR_COMMENT, (token) => (token.startsWith('#') ? '' : token));
  const values: Array<string> = [];
  const options = new Map<string, string>();
  for (const entry of listEntries(text)) {
    const [, name, option = ''] = /^(\w+)\s*=\s*([^]*)$/.exec(entry) ?? [];
    if (name === undefined) {
      values.push(entry);
    } else {
      options.set(name, option);
    }
  }
  return { values, options };
}

/** The text of an argument without its quotes. `quote` is `''` for a bare one. */
function readArgument(argument: string): { quote: string; text: string } {
  const [, quote, text] = /^(["'`])([^]*)\1$/.exec(argument) ?? [];
  return quote === undefined
    ? { quote: '', text: argument }
    : { quote, text: text.replaceAll(/\\(?=["'`])/g, '') };
}

/** The names of the root decorators of `viteSchemaHeader`. */
const VITE_DECORATOR = /^(?:default(?:Required|Sensitive|Dynamic)|generate(?:Ts)?Types)$/;

/** `schema` without the root decorators of `viteSchemaHeader`, of which varlock takes only one. */
export function withoutViteDecorators(schema: string): string {
  const header = schemaHeader(schema);
  let marked = '';
  let next = 0;
  for (const { name, start, end } of readDecorators(header)) {
    if (VITE_DECORATOR.test(name)) {
      marked += `${header.slice(next, start)}\0`;
      next = end;
    }
  }
  marked += header.slice(next);
  const lines = marked.replaceAll(/\0[ \t]*/g, '\0').split('\n');
  const kept = lines.flatMap((line) => {
    const text = line.replaceAll('\0', '').trimEnd();
    return text === '#' && line.includes('\0') ? [] : [text];
  });
  return kept.join('\n') + schema.slice(header.length);
}

// The decorators that write a file on every load. varlock reserves this prefix
// for generators, those of its plugins included, and adds new languages.
const GENERATOR_DECORATOR = /^generate[A-Z]/;

/** A decorator in the header that makes varlock write a file. */
export interface GeneratedOutput {
  /** The decorator, such as `@generateTsTypes`. */
  decorator: string;
  /** Whether the file has TypeScript types. */
  types: boolean;
  /**
   * The `path` argument, or `undefined` when it is not a plain value, such as
   * a function call or a reference to a variable, or when it is missing.
   */
  path: string | undefined;
}

/** The `path` in the arguments of a decorator, when it is a plain value. */
function plainPathArgument({ options }: CallArguments): string | undefined {
  const { quote, text } = readArgument(options.get('path') ?? '');
  // A double-quoted or bare value can expand a variable, and a bare one can
  // call a function.
  const computed = quote === '"' ? /[$`]/ : /[$(`]/;
  return text === '' || (quote !== "'" && computed.test(text)) ? undefined : text;
}

/**
 * What varlock does with a schema: `varlock codegen`, a load, or one of the two for
 * another file that imports the schema.
 */
export type GeneratorRun = 'codegen' | 'codegen-import' | 'load' | 'import';

/** Whether varlock writes the file of a generator with the arguments `args` in a `run`. */
function runsGenerator({ options }: CallArguments, run: GeneratorRun): boolean {
  const isCodegen = run === 'codegen' || run === 'codegen-import';
  const isImport = run === 'import' || run === 'codegen-import';
  return (
    (isCodegen || options.get('auto') !== 'false') &&
    // varlock takes each value but `false`, also a text.
    (!isImport || (options.get('executeWhenImported') ?? 'false') !== 'false')
  );
}

/**
 * The decorators in the header that make varlock write a file, in order:
 * `@generateTsTypes`, the deprecated `@generateTypes(lang=ts, ...)`, and the
 * generators of other languages. In each `run`, varlock replaces the file at the
 * `path`. A load leaves out a decorator with `auto=false`, and an import each one
 * without `executeWhenImported=true`.
 */
export function generatedOutputs(
  schema: string,
  run: GeneratorRun = 'codegen',
): Array<GeneratedOutput> {
  const outputs: Array<GeneratedOutput> = [];
  for (const { name, value } of decoratorsOf(schema)) {
    if (!GENERATOR_DECORATOR.test(name) || !value.startsWith('(')) {
      continue;
    }
    const args = callArguments(value);
    const isLegacy = name === 'generateTypes';
    // varlock rejects `@generateTypes` for another language than TypeScript.
    const isKnown = !isLegacy || readArgument(args.options.get('lang') ?? '').text === 'ts';
    if (isKnown && runsGenerator(args, run)) {
      outputs.push({
        decorator: `@${name}`,
        types: isLegacy || name === 'generateTsTypes',
        path: plainPathArgument(args),
      });
    }
  }
  return outputs;
}

/** The arguments of each `@import` in the header. */
function importArguments(schema: string): Array<CallArguments> {
  return decoratorsOf(schema).flatMap(({ name, value }) =>
    name === 'import' && value.startsWith('(') ? callArguments(value) : [],
  );
}

/** An `@import` in the header. */
export interface SchemaImport {
  /** The path, relative to the schema. One that ends with `/` is a directory. */
  path: string;
  /** Whether varlock always loads the file with all items. */
  isWhole: boolean;
  /** Whether varlock always loads the file with the item `name`. A pattern in `pick` or `omit` does not count. */
  alwaysHas: (name: string) => boolean;
  /** Whether varlock can load the file with the item `name`. */
  canHave: (name: string) => boolean;
}

/** The names in the arguments `keys`, or in one that is a list, such as `[TOKEN, "APP_ENV"]`. */
function itemList(keys: string | ReadonlyArray<string>): Array<string> {
  const entries = typeof keys === 'string' ? listEntries(keys.replaceAll(/^\[|\]$/g, '')) : keys;
  return entries.map((entry) => readArgument(entry).text);
}

/** Whether an import has the item `name`, when varlock loads it. `keys` are the arguments behind the path. */
function hasItem(
  options: CallArguments['options'],
  keys: ReadonlyArray<string>,
  name: string,
): boolean {
  const omitted = options.get('omit');
  if (omitted !== undefined) {
    return itemList(omitted).every((other) => /^\w+$/.test(other) && other !== name);
  }
  const picked = options.get('pick');
  // Names without `pick` are the old form of it.
  const isWhole = picked === undefined && keys.length === 0;
  return isWhole || itemList(picked ?? keys).includes(name);
}

/** Whether an import can have the item `name`. A pattern or a tag, such as `API_*`, can stand for each name. */
function canHaveItem(
  options: CallArguments['options'],
  keys: ReadonlyArray<string>,
  name: string,
): boolean {
  const omitted = options.get('omit');
  if (omitted !== undefined) {
    return !itemList(omitted).includes(name);
  }
  const others = itemList(options.get('pick') ?? keys);
  return hasItem(options, keys, name) || others.some((other) => !/^\w*$/.test(other));
}

/** The imports in the header that varlock can load, also with a condition. */
export function possibleImports(schema: string): Array<SchemaImport> {
  return importArguments(schema).flatMap(({ values: [target, ...keys], options }) => {
    const condition = options.get('enabled') ?? 'true';
    return target === undefined || condition === 'false'
      ? []
      : {
          path: readArgument(target).text,
          // Of the options, only `allowMissing` keeps every item. `pick` and `omit` leave
          // some out, and `enabled` can turn the import off.
          isWhole:
            keys.length === 0 && [...options.keys()].every((option) => option === 'allowMissing'),
          alwaysHas: (name) => condition === 'true' && hasItem(options, keys, name),
          canHave: (name) => canHaveItem(options, keys, name),
        };
  });
}

/** Whether the header has an `@import`, which can bring items from another file. */
export function importsSchema(schema: string): boolean {
  return importArguments(schema).length > 0;
}

/** The paths in the header that `@import` always loads with all items. */
export function wholeImports(schema: string): Array<string> {
  return possibleImports(schema).flatMap((entry) => (entry.isWhole ? entry.path : []));
}

/** Whether varlock skips the whole file. A condition can also do that. */
export function isDisabled(schema: string): boolean {
  return decoratorsOf(schema).some(
    ({ name, value }) => name === 'disable' && (value === '' || value === '=true'),
  );
}

/**
 * Whether varlock can load other files for the header than the `known` number of imports,
 * or leave the file out. The answer is also yes for a decorator in a comment, or in a
 * place where the other functions of this file do not find it.
 */
export function hasOtherImports(schema: string, known: number): boolean {
  const header = schemaHeader(schema);
  return [...header.matchAll(/@import\(/g)].length !== known || /@disable\b/.test(header);
}

/** Whether the header makes items public unless they are marked `@sensitive`. */
export function isPublicByDefault(schema: string): boolean {
  return decoratorsOf(schema).some(
    ({ name, value }) => name === 'defaultSensitive' && value === '=false',
  );
}

/**
 * The variable that `@currentEnv=$NAME` in the header names, or `undefined`
 * when the header has no `@currentEnv` or computes it with a function.
 */
export function currentEnvVariable(schema: string): string | undefined {
  const decorator = decoratorsOf(schema).find(({ name }) => name === 'currentEnv');
  return /^=\$([A-Za-z_]\w*)$/.exec(decorator?.value ?? '')?.[1];
}

/** Whether a decorator selects the environment. `@envFlag` is the older name. */
function isEnvironmentDecorator({ name }: Decorator): boolean {
  return name === 'currentEnv' || name === 'envFlag';
}

/** The names that the value of `@currentEnv` in the header refers to. */
export function currentEnvReferences(schema: string): Array<string> {
  const decorator = decoratorsOf(schema).find(isEnvironmentDecorator);
  if (decorator === undefined) {
    return [];
  }
  const { value } = decorator;
  // The older `@envFlag` also takes the name of the item as a text.
  const name =
    decorator.name === 'envFlag' ? /^=["']?([A-Za-z_]\w*)["']?$/.exec(value)?.[1] : undefined;
  return name === undefined ? referencesInCalls(value) : [name];
}

/**
 * Whether the header selects the environment with `@currentEnv` (or the older
 * `@envFlag`). varlock then ignores its `--env` option.
 */
export function setsCurrentEnv(schema: string): boolean {
  return decoratorsOf(schema).some(isEnvironmentDecorator);
}

export interface ModeCheck {
  /** Vite's resolved mode. */
  mode: string;
  /** The mode that Vite uses when none is given, for this command. */
  defaultMode: string;
  /** The `vp` command, for the suggested command line. */
  command: string;
  /** The variable that `@currentEnv=$NAME` names, or `undefined` for a function. */
  variable: string | undefined;
  /** The environment whose files varlock looked for. */
  environment: string | undefined;
  /** The env files of the mode, which varlock did not load. */
  modeFiles: ReadonlyArray<string>;
  /** The env files of `environment`. */
  files: ReadonlyArray<string>;
}

/**
 * The warning for a Vite mode whose env files varlock does not load, because
 * the schema selects another environment with `@currentEnv`.
 */
export function modeMismatchWarning(check: ModeCheck): string {
  const { mode, variable, environment, modeFiles, files } = check;
  const effect =
    modeFiles.length > 0
      ? `does not load ${modeFiles.join(' and ')}`
      : `loads ${files.join(' and ')}`;
  const decorator = `\`@currentEnv${variable === undefined ? '' : `=$${variable}`}\``;
  const selection = environment === undefined ? 'has no value' : `selects "${environment}"`;
  const commandLine = `vp ${check.command}${mode === check.defaultMode ? '' : ` --mode ${mode}`}`;
  const fix =
    variable === undefined
      ? ''
      : ` To select "${mode}", run \`${variable}=${mode} ${commandLine}\`.`;
  return `The Vite mode is "${mode}", but varlock ${effect}, because ${decorator} ${selection}.${fix}`;
}
