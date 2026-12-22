// Text helpers for the `.env.schema` header: the comment blocks with the root
// decorators before the first item.

import { closingBracket, references } from './schema-items.ts';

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
 * - `@defaultSensitive=false` becomes `@defaultSensitive=inferFromPrefix('VITE_')`
 *   in a project with a client app, so that, like in Vite, only `VITE_*`
 *   variables are public by default.
 * - In a project without one, it gets `@defaultDynamic=true`: a build would
 *   otherwise put the public values of the build machine into server code.
 *
 * A schema without a header stays unchanged.
 */
export function adoptViteSchemaHeader(schema: string, clientApp: boolean): string {
  const header = schemaHeader(schema);
  if (header === undefined) {
    return schema;
  }
  const adopted = header.replace(TS_TYPES_DECORATOR, (match, args: string) => {
    if (/\bimportMetaEnv\s*=/.test(args)) {
      return match;
    }
    const options = args.trim() ? `${args}, ` : '';
    return `@generateTsTypes(${options}importMetaEnv=none)`;
  });
  const sensitivity = clientApp
    ? "@defaultSensitive=inferFromPrefix('VITE_')"
    : '@defaultSensitive=false @defaultDynamic=true';
  return adopted.replace(PUBLIC_BY_DEFAULT, sensitivity) + schema.slice(header.length);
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

/** The offset of the `)` that closes the argument list that starts at `start`. */
function argumentsEnd(header: string, start: number): number | undefined {
  // The `#` at the start of each line is not a comment in the call.
  return closingBracket(header.replaceAll('\n#', '\n '), start - 1);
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

const IMPORT_DECORATOR = onDecoratorLine(/@import\(/g);
// Of the options, only `allowMissing` keeps every item. `pick` and `omit` leave
// some out, and `enabled` can turn the import off.
const WHOLE_IMPORT =
  /^\s*(?:"([^"]*)"|'([^']*)'|([^\s,"'()]+))[\s,]*(?:allowMissing\s*=\s*\w+[\s,]*)?$/;

/** Whether the header has an `@import`, which can bring items from another file. */
export function importsSchema(schema: string): boolean {
  return (schemaHeader(schema) ?? '').search(IMPORT_DECORATOR) !== -1;
}

/**
 * The paths in the header that `@import` loads with all items, relative to the
 * schema. A path that ends with `/` is a directory.
 */
export function wholeImports(schema: string): Array<string> {
  const header = schemaHeader(schema) ?? '';
  return [...header.matchAll(IMPORT_DECORATOR)].flatMap((match) => {
    const start = match.index + match[0].length;
    // The call can have line breaks, each with the `#` of the next line.
    const args = header.slice(start, argumentsEnd(header, start)).replaceAll('\n#', ' ');
    const [, double, single, bare] = WHOLE_IMPORT.exec(args) ?? [];
    return double ?? single ?? bare ?? [];
  });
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

/**
 * The variable that `@currentEnv=$NAME` in the header names, or `undefined`
 * when the header has no `@currentEnv` or computes it with a function.
 */
export function currentEnvVariable(schema: string): string | undefined {
  const header = schemaHeader(schema);
  return header === undefined ? undefined : CURRENT_ENV_DECORATOR.exec(header)?.[1];
}

/** The names that the value of `@currentEnv` in the header refers to. */
export function currentEnvReferences(schema: string): Array<string> {
  const header = schemaHeader(schema) ?? '';
  const match = ANY_CURRENT_ENV_DECORATOR.exec(header);
  if (match === null) {
    return [];
  }
  const start = match.index + match[0].length;
  const [line] = header.slice(start).split('\n', 1);
  // A call can have line breaks.
  const call = line.indexOf('(');
  const end = call === -1 ? undefined : argumentsEnd(header, start + call + 1);
  return references(header.slice(start, Math.max(start + line.length, end ?? 0)));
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
