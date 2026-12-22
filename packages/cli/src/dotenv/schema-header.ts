// Text helpers for the `.env.schema` header: the comment blocks with the root
// decorators before the first item.

// An env-spec divider, such as `# ---` or `# ======`.
const DIVIDER_LINE = /^#[ \t]*[-=*#]{3,}/;
const BLANK_LINE = /^[ \t]*\r?$/;

/**
 * `pattern` on a decorator line: a comment whose text starts with `@`, or that
 * closes a call of an earlier line, such as `# ) @currentEnv=$APP_ENV`. varlock
 * reads every other comment as text, such as `# Add @currentEnv=$APP_ENV here`
 * or a decorator that is commented out (`# # @currentEnv=$APP_ENV`), and also
 * what follows ` #` on a decorator line.
 */
function onDecoratorLine(pattern: RegExp): RegExp {
  const before = String.raw`^#[ \t]*(?:(?:@|[^()\n]*\))(?:[^#\n]|(?<=\S)#)*[ \t])?`;
  return new RegExp(`(?<=${before})${pattern.source}`, `m${pattern.flags}`);
}

const TS_TYPES_DECORATOR = onDecoratorLine(/@generateTsTypes\(([^()]*)\)/);
// The deprecated form of `@generateTsTypes(...)`, which varlock still supports.
const LEGACY_TS_TYPES_DECORATOR = onDecoratorLine(
  /@generateTypes\(([^()]*\blang\s*=\s*(?:'ts'|"ts"|ts\b)[^()]*)\)/,
);
const PUBLIC_BY_DEFAULT = onDecoratorLine(/@defaultSensitive=false\b/);
const CURRENT_ENV_DECORATOR = onDecoratorLine(/@currentEnv=\$([A-Za-z_]\w*)\b/);
const ANY_CURRENT_ENV_DECORATOR = onDecoratorLine(/@(?:currentEnv|envFlag)\b/);

interface HeaderRange {
  /** The end of the last comment line in the last header block. */
  commentsEnd: number;
  /** The end of the last header block, after its divider line if it has one. */
  end: number;
}

/**
 * Find the header as env-spec does: the comment blocks before the first item.
 * A blank line, a divider, or the end of the file closes a comment block. The
 * comment lines directly above an item document that item, so they are not
 * part of the header. Offsets point before the line break.
 */
function findHeader(schema: string): HeaderRange | undefined {
  const lines = schema.split('\n');
  let header: HeaderRange | undefined;
  let offset = 0;
  let index = 0;
  const skipLine = () => {
    offset += lines[index].length + 1;
    index++;
  };
  while (index < lines.length) {
    const line = lines[index];
    if (BLANK_LINE.test(line) || DIVIDER_LINE.test(line)) {
      skipLine();
      continue;
    }
    if (!line.startsWith('#')) {
      break;
    }
    let commentsEnd = offset;
    while (
      index < lines.length &&
      lines[index].startsWith('#') &&
      !DIVIDER_LINE.test(lines[index])
    ) {
      commentsEnd = offset + lines[index].length;
      skipLine();
    }
    if (index === lines.length || BLANK_LINE.test(lines[index])) {
      header = { commentsEnd, end: commentsEnd };
    } else if (DIVIDER_LINE.test(lines[index])) {
      header = { commentsEnd, end: offset + lines[index].length };
      skipLine();
    } else {
      break;
    }
  }
  return header;
}

function schemaHeader(schema: string): string | undefined {
  const header = findHeader(schema);
  return header === undefined ? undefined : schema.slice(0, header.end);
}

/**
 * Adapt the header that `varlock init` writes to a Vite project:
 *
 * - `@generateTsTypes(...)` gets `importMetaEnv=none`, because Vite exposes
 *   only `VITE_*` variables on `import.meta.env`, and `vite/client` types them.
 * - `@defaultSensitive=false` becomes `@defaultSensitive=inferFromPrefix('VITE_')`,
 *   so that, like in Vite, only `VITE_*` variables are public by default.
 *   `inferVitePrefix: false` keeps it for a project without a client bundle,
 *   where every variable would become sensitive.
 *
 * A schema without a header stays unchanged.
 */
export function adoptViteSchemaHeader(
  schema: string,
  options: { inferVitePrefix?: boolean } = {},
): string {
  const header = schemaHeader(schema);
  if (header === undefined) {
    return schema;
  }
  let adopted = header.replace(TS_TYPES_DECORATOR, (match, args: string) => {
    if (/\bimportMetaEnv\s*=/.test(args)) {
      return match;
    }
    const options = args.trim() ? `${args}, ` : '';
    return `@generateTsTypes(${options}importMetaEnv=none)`;
  });
  if (options.inferVitePrefix !== false) {
    adopted = adopted.replace(PUBLIC_BY_DEFAULT, "@defaultSensitive=inferFromPrefix('VITE_')");
  }
  return adopted + schema.slice(header.length);
}

// The placeholder item that `varlock init` always writes after the header,
// with the blank lines after it.
const EXAMPLE_PLACEHOLDER =
  /^# example env variable injected by `varlock init`[^\n]*\n#[^\n]*\nEXAMPLE_ITEM="delete me!"[ \t]*\r?\n(?:[ \t]*\r?\n)*/m;

/** Remove the `EXAMPLE_ITEM` placeholder that `varlock init` writes, when it is unchanged. */
export function removeExamplePlaceholder(schema: string): string {
  return schema.replace(EXAMPLE_PLACEHOLDER, '');
}

/**
 * Whether `schema` still has the unchanged `EXAMPLE_ITEM` placeholder, so it
 * is the draft of a `varlock init` that stopped before `vp dotenv init` could
 * adapt it.
 */
export function hasExamplePlaceholder(schema: string): boolean {
  return EXAMPLE_PLACEHOLDER.test(schema);
}

const TYPES_PATH_ARGUMENT = /(?:^|[\s,])path\s*=\s*(?:'([^']*)'|"([^"]*)"|([^,\s)]+))/;

/** The decorator in `header` that generates TypeScript types, preferring the current form. */
function tsTypesDecorator(header: string): RegExp | undefined {
  return [TS_TYPES_DECORATOR, LEGACY_TS_TYPES_DECORATOR].find((decorator) =>
    decorator.test(header),
  );
}

// The decorators that write a file on every load. varlock reserves this prefix
// for generators, those of its plugins included, and adds new languages.
const GENERATOR_DECORATOR = onDecoratorLine(/@(generate[A-Z]\w*)\(/g);
const TS_LANGUAGE_ARGUMENT = /(?:^|[\s,])lang\s*=\s*(?:'ts'|"ts"|ts\b)/;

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

/**
 * The offset of the `)` that closes the argument list that starts at `start`,
 * after nested calls and quoted values, or `undefined` without one.
 */
function argumentsEnd(text: string, start: number): number | undefined {
  let depth = 1;
  let quote: string | undefined;
  for (let at = start; at < text.length; at++) {
    const char = text[at];
    if (quote !== undefined) {
      if (char === '\\') {
        at++;
      } else if (char === quote) {
        quote = undefined;
      }
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (char === '(') {
      depth++;
    } else if (char === ')' && --depth === 0) {
      return at;
    }
  }
  return undefined;
}

/** The `path` in the arguments of a decorator, when it is a plain value. */
function plainPathArgument(args: string): string | undefined {
  const match = TYPES_PATH_ARGUMENT.exec(args);
  if (!match) {
    return undefined;
  }
  const [, single, double, bare] = match;
  // A double-quoted or bare value can expand a variable, and a bare one can
  // call a function.
  const value = double ?? bare;
  return single ?? (value !== undefined && !/[$('"`]/.test(value) ? value : undefined);
}

/**
 * The decorators in the header that make varlock write a file, in order:
 * `@generateTsTypes`, the deprecated `@generateTypes(lang=ts, ...)`, and the
 * generators of other languages. varlock writes every one of them on each
 * load, and replaces the file at its `path`.
 */
export function generatedOutputs(schema: string): Array<GeneratedOutput> {
  const header = schemaHeader(schema);
  if (header === undefined) {
    return [];
  }
  const outputs: Array<GeneratedOutput> = [];
  for (const match of header.matchAll(GENERATOR_DECORATOR)) {
    const start = match.index + match[0].length;
    const args = header.slice(start, argumentsEnd(header, start) ?? header.length);
    const isLegacy = match[1] === 'generateTypes';
    // varlock rejects `@generateTypes` for another language than TypeScript.
    if (!isLegacy || TS_LANGUAGE_ARGUMENT.test(args)) {
      outputs.push({
        decorator: `@${match[1]}`,
        types: isLegacy || match[1] === 'generateTsTypes',
        path: plainPathArgument(args),
      });
    }
  }
  return outputs;
}

/** `schema` with the `path` of the types decorator in the header set to `file`. */
export function setTypesFilePath(schema: string, file: string): string {
  const header = schemaHeader(schema);
  const decorator = header === undefined ? undefined : tsTypesDecorator(header);
  if (header === undefined || decorator === undefined) {
    return schema;
  }
  const updated = header.replace(decorator, (match, args: string) => {
    // The match starts with the separator before `path`, which stays.
    const withPath = args.replace(TYPES_PATH_ARGUMENT, (argument) =>
      argument.replace(/path\s*=[\s\S]*$/, `path=${file}`),
    );
    return `${match.slice(0, match.indexOf('(') + 1)}${withPath})`;
  });
  return updated + schema.slice(header.length);
}

/** Whether the header makes items public unless they are marked `@sensitive`. */
export function isPublicByDefault(schema: string): boolean {
  const header = schemaHeader(schema);
  return header !== undefined && PUBLIC_BY_DEFAULT.test(header);
}

// Env files that are not the values of one environment.
const NOT_ENVIRONMENTS = new Set([
  'schema',
  'local',
  'example',
  'sample',
  'template',
  'dist',
  'default',
  'defaults',
]);

/**
 * The environments that have their own env files among `fileNames`, as
 * `production` for `.env.production` or `.env.production.local`.
 */
export function environmentsWithEnvFiles(fileNames: ReadonlyArray<string>): Array<string> {
  const environments = new Set<string>();
  for (const fileName of fileNames) {
    const name = /^\.env\.([^.]+)(?:\.local)?$/.exec(fileName)?.[1];
    if (name !== undefined && !NOT_ENVIRONMENTS.has(name)) {
      environments.add(name);
    }
  }
  return [...environments].toSorted();
}

const ITEM_LINE = /^([A-Za-z_][\w.-]*)[ \t]*=/;
const SENSITIVITY_DECORATOR = /@(?:sensitive|public)\b/;
const SENSITIVITY_ABOVE_ITEM = onDecoratorLine(SENSITIVITY_DECORATOR);

interface SchemaItem {
  key: string;
  /** The index of the item line in `lines`. */
  line: number;
  /** Whether the item sets `@sensitive` or `@public`. */
  setsSensitivity: boolean;
}

interface SchemaItems {
  /** The offset where the lines after the header start. */
  start: number;
  /** The lines after the header. */
  lines: Array<string>;
  items: Array<SchemaItem>;
}

/** The result of `markItemsPublic`. */
export interface MarkedSchema {
  schema: string;
  /** The keys of the items that got `@public`. */
  marked: Array<string>;
}

/**
 * The items after the header. The decorators of an item are the comment
 * lines directly above it and a comment after its value.
 */
function schemaItems(schema: string): SchemaItems {
  const start = findHeader(schema)?.end ?? 0;
  const lines = schema.slice(start).split('\n');
  const items: Array<SchemaItem> = [];
  let decorators = '';
  for (const [index, line] of lines.entries()) {
    if (BLANK_LINE.test(line) || DIVIDER_LINE.test(line)) {
      decorators = '';
      continue;
    }
    if (line.startsWith('#')) {
      decorators += `${line}\n`;
      continue;
    }
    const key = ITEM_LINE.exec(line)?.[1];
    if (key !== undefined) {
      const setsSensitivity =
        SENSITIVITY_ABOVE_ITEM.test(decorators) || SENSITIVITY_DECORATOR.test(line);
      items.push({ key, line: index, setsSensitivity });
    }
    decorators = '';
  }
  return { start, lines, items };
}

/** The names of the items in `schema`. */
export function itemNames(schema: string): Array<string> {
  return schemaItems(schema).items.map((item) => item.key);
}

/**
 * The items that `@defaultSensitive=inferFromPrefix(prefix)` makes sensitive:
 * those without the prefix that set neither `@sensitive` nor `@public`.
 */
export function itemsSensitiveByDefault(schema: string, prefix: string): Array<string> {
  return schemaItems(schema)
    .items.filter((item) => !item.key.startsWith(prefix) && !item.setsSensitivity)
    .map((item) => item.key);
}

/**
 * Keys that Vite or Node.js tools set, not the project: Vite puts `MODE`,
 * `DEV`, `PROD`, `SSR`, and `BASE_URL` on `import.meta.env`, and tools set
 * `NODE_ENV`. The code scan of `varlock init` adds them as items when the
 * code reads them. Sensitive, `NODE_ENV=development` would fail varlock's
 * leak detection in every module that Vite serves.
 */
export const RUNTIME_ENV_KEYS: ReadonlyArray<string> = [
  'NODE_ENV',
  'MODE',
  'DEV',
  'PROD',
  'SSR',
  'BASE_URL',
];

/**
 * `schema` with `# @public` above each item in `keys` that sets neither
 * `@sensitive` nor `@public`, and the keys of those items.
 */
export function markItemsPublic(schema: string, keys: ReadonlyArray<string>): MarkedSchema {
  const { start, lines, items } = schemaItems(schema);
  const targets = items.filter((item) => keys.includes(item.key) && !item.setsSensitivity);
  for (const item of targets.toReversed()) {
    const eol = lines[item.line].endsWith('\r') ? '\r' : '';
    lines.splice(item.line, 0, `# @public${eol}`);
  }
  return {
    schema: schema.slice(0, start) + lines.join('\n'),
    marked: targets.map((item) => item.key),
  };
}

// A Vite command that serves or builds a client app, as in `vp build`,
// `vite build`, or `vite` with options or a root. Not `vp run build`, which
// names a task, or `vite-node` and `vitepress`.
const CLIENT_APP_COMMAND =
  /(?:^|[\s;&|(])(?:vp|vite-plus)\s+(?:dev|build|preview)\b|(?:^|[\s;&|(])vite(?=\s*$|\s*[;&|)]|\s+(?:dev|serve|build|preview)\b|\s+[-./])/;

/**
 * Whether a project serves or builds a client app with Vite, from its
 * `package.json` scripts and whether it has an `index.html`. Only then does
 * `VITE_*` reach the browser. A server, such as an Express or egg app, has no
 * client bundle.
 */
export function servesClientApp(
  scripts: Readonly<Record<string, string>>,
  hasIndexHtml: boolean,
): boolean {
  return hasIndexHtml || Object.values(scripts).some((command) => CLIENT_APP_COMMAND.test(command));
}

/**
 * The variable that `@currentEnv=$NAME` in the header names, or `undefined`
 * when the header has no `@currentEnv` or computes it with a function.
 */
export function currentEnvVariable(schema: string): string | undefined {
  const header = schemaHeader(schema);
  return header === undefined ? undefined : CURRENT_ENV_DECORATOR.exec(header)?.[1];
}

/**
 * Whether the header selects the environment with `@currentEnv` (or the older
 * `@envFlag`). varlock then ignores its `--env` option.
 */
export function setsCurrentEnv(schema: string): boolean {
  const header = schemaHeader(schema);
  return header !== undefined && ANY_CURRENT_ENV_DECORATOR.test(header);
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
