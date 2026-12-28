// Text helpers for the `.env.schema` header: the comment blocks with the root
// decorators before the first item.

import { closingBracket, referencesInCalls } from './schema-items.ts';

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

const PUBLIC_BY_DEFAULT = onDecoratorLine(/@defaultSensitive=false\b/);
const CURRENT_ENV_DECORATOR = onDecoratorLine(/@currentEnv=\$([A-Za-z_]\w*)\b/);
const ANY_CURRENT_ENV_DECORATOR = onDecoratorLine(/@(?:currentEnv|envFlag)\b/);

/**
 * The header as env-spec finds it: the comment blocks before the first item. The
 * comment lines directly above an item document that item, so they are not part
 * of the header.
 */
function schemaHeader(schema: string): string {
  const lines = schema.split('\n');
  const item = lines.findIndex((line) => !line.startsWith('#') && !BLANK_LINE.test(line));
  if (item === -1) {
    return schema;
  }
  const last = lines
    .slice(0, item)
    .findLastIndex((line) => BLANK_LINE.test(line) || DIVIDER_LINE.test(line));
  return lines.slice(0, last + 1).join('\n');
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
export function viteSchemaHeader(typesFile: string, publicPrefix: string | undefined): string {
  const defaults =
    publicPrefix === undefined
      ? '@defaultSensitive=false @defaultDynamic=true'
      : `@defaultSensitive=inferFromPrefix('${publicPrefix}')`;
  return `# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer ${defaults}
# @generateTsTypes(path=${typesFile}, importMetaEnv=none)
# ----------
`;
}

/** The offset of the `)` that closes the argument list that starts at `start`. */
function argumentsEnd(header: string, start: number): number | undefined {
  // The `#` at the start of each line is not a comment in the call.
  return closingBracket(header.replaceAll('\n#', '\n '), start - 1);
}

/** The root decorators of `viteSchemaHeader`, with a value, and without their arguments. */
const VITE_DECORATOR = onDecoratorLine(
  /@(?:default(?:Required|Sensitive|Dynamic)|generate(?:Ts)?Types)\b(?:=[^\s(]*)?/g,
);

/** `schema` without the root decorators of `viteSchemaHeader`, of which varlock takes only one. */
export function withoutViteDecorators(schema: string): string {
  const header = schemaHeader(schema);
  let marked = '';
  let next = 0;
  for (const { 0: decorator, index } of header.matchAll(VITE_DECORATOR)) {
    const end = index + decorator.length;
    marked += `${header.slice(next, index)}\0`;
    next = header[end] === '(' ? (argumentsEnd(header, end + 1) ?? end) + 1 : end;
  }
  marked += header.slice(next);
  const lines = marked.replaceAll(/\0[ \t]*/g, '\0').split('\n');
  const kept = lines.flatMap((line) => {
    const text = line.replaceAll('\0', '').trimEnd();
    return text === '#' && line.includes('\0') ? [] : [text];
  });
  return kept.join('\n') + schema.slice(header.length);
}

const TYPES_PATH_ARGUMENT = /(?:^|[\s,])path\s*=\s*(?:'([^']*)'|"([^"]*)"|([^,\s)]+))/;

// The decorators that write a file on every load. varlock reserves this prefix
// for generators, those of its plugins included, and adds new languages.
const GENERATOR_DECORATOR = onDecoratorLine(/@(generate[A-Z]\w*)\(/g);
// varlock takes each value but `false`, also a text.
const WHEN_IMPORTED_ARGUMENT = /(?:^|[\s,])executeWhenImported\s*=\s*(?!false\b)/;
const MANUAL_ARGUMENT = /(?:^|[\s,])auto\s*=\s*false\b/;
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
 * What varlock does with a schema: `varlock codegen`, a load, or a load of another
 * file that imports the schema.
 */
export type GeneratorRun = 'codegen' | 'load' | 'import';

/** Whether varlock writes the file of a generator with the arguments `args` in a `run`. */
function runsGenerator(args: string, run: GeneratorRun): boolean {
  return (
    (run === 'codegen' || !MANUAL_ARGUMENT.test(args)) &&
    (run !== 'import' || WHEN_IMPORTED_ARGUMENT.test(args))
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
  const header = schemaHeader(schema);
  const outputs: Array<GeneratedOutput> = [];
  for (const match of header.matchAll(GENERATOR_DECORATOR)) {
    const start = match.index + match[0].length;
    const args = header.slice(start, argumentsEnd(header, start) ?? header.length);
    if (!runsGenerator(args, run)) {
      continue;
    }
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

const IMPORT_DECORATOR = onDecoratorLine(/@import\(/g);
// Of the options, only `allowMissing` keeps every item. `pick` and `omit` leave
// some out, and `enabled` can turn the import off.
const WHOLE_IMPORT =
  /^\s*(?:(["'`])([^"'`]*)\1|([^\s,"'`()]+))[\s,]*(?:allowMissing\s*=\s*\w+[\s,]*)?$/;

/** Whether the header has an `@import`, which can bring items from another file. */
export function importsSchema(schema: string): boolean {
  return schemaHeader(schema).search(IMPORT_DECORATOR) !== -1;
}

/**
 * The paths in the header that `@import` loads with all items, relative to the
 * schema. A path that ends with `/` is a directory.
 */
export function wholeImports(schema: string): Array<string> {
  const header = schemaHeader(schema);
  return [...header.matchAll(IMPORT_DECORATOR)].flatMap((match) => {
    const start = match.index + match[0].length;
    // The call can have line breaks, each with the `#` of the next line.
    const args = header.slice(start, argumentsEnd(header, start)).replaceAll('\n#', ' ');
    const [, , quoted, bare] = WHOLE_IMPORT.exec(args) ?? [];
    return quoted ?? bare ?? [];
  });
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
  return PUBLIC_BY_DEFAULT.test(schemaHeader(schema));
}

/**
 * The variable that `@currentEnv=$NAME` in the header names, or `undefined`
 * when the header has no `@currentEnv` or computes it with a function.
 */
export function currentEnvVariable(schema: string): string | undefined {
  return CURRENT_ENV_DECORATOR.exec(schemaHeader(schema))?.[1];
}

/** The names that the value of `@currentEnv` in the header refers to. */
export function currentEnvReferences(schema: string): Array<string> {
  const header = schemaHeader(schema);
  const match = ANY_CURRENT_ENV_DECORATOR.exec(header);
  if (match === null) {
    return [];
  }
  const start = match.index + match[0].length;
  const [line] = header.slice(start).split('\n', 1);
  // A call can have line breaks.
  const call = line.indexOf('(');
  const end = call === -1 ? undefined : argumentsEnd(header, start + call + 1);
  const value = header.slice(start, Math.max(start + line.length, end ?? 0));
  // The older `@envFlag` also takes the name of the item as a text.
  const name =
    match[0] === '@envFlag' ? /^=["']?([A-Za-z_]\w*)(?![\w(])/.exec(value)?.[1] : undefined;
  return name === undefined ? referencesInCalls(value) : [name];
}

/**
 * Whether the header selects the environment with `@currentEnv` (or the older
 * `@envFlag`). varlock then ignores its `--env` option.
 */
export function setsCurrentEnv(schema: string): boolean {
  return ANY_CURRENT_ENV_DECORATOR.test(schemaHeader(schema));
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
