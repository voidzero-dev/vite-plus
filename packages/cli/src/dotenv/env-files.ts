// The env files next to a schema, and the values that they have.

import fs from 'node:fs';
import path from 'node:path';

import type { RunCommandResult } from '../utils/command.ts';
import { displayRelative, isSamePath, realPath } from '../utils/path.ts';
import { parseEnvGraph } from './env-graph.ts';
import { replacedFiles } from './generated-files.ts';
import { ignoredFiles } from './git-ignore.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { loadedText } from './integration.ts';
import {
  currentEnvVariable,
  isDisabled,
  possibleImports,
  setsCurrentEnv,
} from './schema-header.ts';
import { itemValues, readValue } from './schema-items.ts';
import { withTemporaryDirectory } from './temporary-directory.ts';
import type { SchemaEntry, SchemaText } from './varlock.ts';
import { DOTENV_SCHEMA_FILE, importedEntry, loadGraphArgs, schemaEntries } from './varlock.ts';

export const ENV_FILE = /^\.env(?:\.|$)/;
/** Notes and types, which are no env files. varlock loads such a file only for an environment `md`. */
const OTHER_FILE = /\.(?:md|d\.ts)$/;
/** The parts of a name that say that a file is an example, in the order of preference. */
const EXAMPLE_WORDS = [
  'example',
  'examples',
  'sample',
  'samples',
  'template',
  'tpl',
  'dist',
  'default',
  'defaults',
];
/** varlock rejects most names with more parts, such as `.env.example.docker`. */
const LOADABLE = /^\.env(?:\.[^.]+(?:\.local)?)?$/;
/** The names that varlock takes for the file of an environment. The last part can be a kind of file. */
const SELECTABLE = /^\.env\.[^.]+(?:\.(?:schema|sample|example|defaults?|local|override))?$/;

// The last part of an env file name that names no environment: the files of
// varlock and other tools, encrypted copies, backups, and other formats.
const NO_ENVIRONMENT =
  /^(?:schema|local|keys|vault|me|enc|encrypted|gpg|age|sops|op|bak|backup|old|orig|save|swp|tmp|json|ya?ml|md|ts|js|sh)$/;

/** The env files of a directory. */
export interface EnvFiles {
  /** The files that varlock loads, in one environment or in all. */
  loaded: ReadonlyArray<string>;
  /**
   * The files that say which variables a project needs, such as `.env.example`.
   * A new schema has the text of the first one.
   */
  examples: ReadonlyArray<string>;
  /** Directories with the name of an env file, which varlock cannot read. */
  directories: ReadonlyArray<string>;
  /** Files such as `.env.prod.eu`, which varlock cannot load: an environment has no dot. */
  unloadable: ReadonlyArray<string>;
}

/**
 * The place of the example file `name` in the order of preference, or `undefined`
 * for another file: `.env.example`, then `.env.local.example`, then a file for one
 * use, such as `.env.example.docker` or `.env.e2e.example`.
 */
function exampleRank(name: string): number | undefined {
  const parts = name.split('.').slice(2);
  const words = parts.flatMap((part) => part.split(/[-_]/));
  const rank = words.map((word) => EXAMPLE_WORDS.indexOf(word)).find((index) => index !== -1);
  if (rank === undefined || words.length === 1) {
    return rank;
  }
  const isLocal = parts.length === 2 && parts[0] === 'local';
  return rank + EXAMPLE_WORDS.length * (isLocal ? 1 : 2);
}

/** The environment of an env file, such as `production` for `.env.production.local`. */
export function environmentOf(fileName: string): string | undefined {
  const name = /^\.env\.([^.]+)(?:\.local)?$/.exec(fileName)?.[1];
  const isOther =
    name === undefined || NO_ENVIRONMENT.test(name) || exampleRank(fileName) !== undefined;
  return isOther ? undefined : name;
}

/** Whether varlock loads the file `name`, in one environment or in all. */
function isLoaded(name: string): boolean {
  return name === '.env' || name === '.env.local' || environmentOf(name) !== undefined;
}

/** Whether `name` is the env file of an environment with a dot in its name, such as `.env.prod.eu`. */
function isUnloadable(name: string): boolean {
  const last = /^\.env\.[^.]+\.(?:[^.]+\.)*?([^.]+)(?:\.local)?$/.exec(name)?.[1];
  return last !== undefined && !NO_ENVIRONMENT.test(last) && exampleRank(name) === undefined;
}

/** The env files in `directory`, without `.env.schema`. */
export function findEnvFiles(directory: string): EnvFiles {
  const files: Array<string> = [];
  const directories: Array<string> = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (ENV_FILE.test(entry.name) && !OTHER_FILE.test(entry.name)) {
      (entry.isDirectory() ? directories : files).push(entry.name);
    }
  }
  const names = files.toSorted();
  const examples = names.flatMap((name) => {
    const rank = exampleRank(name);
    return rank === undefined ? [] : [{ name, rank }];
  });
  return {
    loaded: names.filter(isLoaded),
    examples: examples.toSorted((left, right) => left.rank - right.rank).map(({ name }) => name),
    directories: directories.toSorted(),
    unloadable: names.filter(isUnloadable),
  };
}

/** The text of `file`, `''` when this user cannot read it. varlock then says so. */
function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** Whether `file` is a regular file. A read of a named pipe, such as the `.env` of 1Password, asks the user. */
function isRegularFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    // It does not exist, this user cannot enter its directory, or it is a link to itself.
    return false;
  }
}

/**
 * The text of `file`, or `undefined` when varlock cannot load it. A read of a named pipe,
 * such as the `.env` of 1Password, asks the user, so its text is `''` here.
 */
function schemaText(file: string): string | undefined {
  try {
    if (fs.statSync(file).isDirectory()) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return isRegularFile(file) ? readText(file) : '';
}

/**
 * A variable to which varlock itself gives a value, such as `VARLOCK_BRANCH` with the branch in
 * Git, which can have the name of an example file. `VARLOCK_ENV` is `development`, `preview`,
 * `staging`, `production`, or `test`, and the files of these always count.
 */
const BUILT_IN_VARIABLE = /^VARLOCK_(?!ENV$)/;

/**
 * The environments that a `@currentEnv` in one of `files`, those that varlock can load,
 * selects now. `undefined` when only varlock can tell, as for `APP_ENV=$DEPLOY_ENV`.
 */
function selectedEnvironments(files: ReadonlyArray<SchemaText>): ReadonlyArray<string> | undefined {
  const selectors = files.filter(({ schema }) => setsCurrentEnv(schema));
  const items = selectors.length === 0 ? [] : files.map(({ schema }) => itemValues(schema));
  const environments = new Set<string>();
  for (const { schema } of selectors) {
    const variable = currentEnvVariable(schema);
    const values = items.map((texts) => readValue(texts.get(variable ?? '') ?? ''));
    if (variable === undefined || values.some(({ isComputed }) => isComputed)) {
      return undefined;
    }
    const { [variable]: shellValue, __VARLOCK_ENV: parentGraph } = process.env;
    // varlock ignores a value that a parent varlock gave to this shell, and finds it again.
    if (BUILT_IN_VARIABLE.test(variable) && (!shellValue || parentGraph)) {
      return undefined;
    }
    for (const value of [shellValue, ...values.map(({ text }) => text)]) {
      if (value) {
        environments.add(value);
      }
    }
  }
  return [...environments];
}

/** A file that varlock can load for an entry. */
interface LoadableFile extends SchemaText {
  /** Whether only varlock can tell if the environment is the one of this file. */
  isUncertain: boolean;
}

/**
 * The env files that varlock can load in `directory`, none when this user cannot read it.
 * `selected` has the result of `selectedEnvironments`: the files of these environments can have
 * a name that `environmentOf` takes for an example or a backup, such as `.env.default`.
 */
function loadableNames(
  directory: string,
  selected: ReadonlyArray<string> | undefined,
): Array<{ name: string; isUncertain: boolean }> {
  // The type of the variable can change the case of its value.
  const selectedNames = new Set(
    selected?.flatMap((environment) => {
      const name = `.env.${environment.toLowerCase()}`;
      return [name, `${name}.local`];
    }),
  );
  try {
    const { loaded } = findEnvFiles(directory);
    const others = fs
      .readdirSync(directory)
      .filter(
        (name) =>
          SELECTABLE.test(name) &&
          name !== DOTENV_SCHEMA_FILE &&
          !loaded.includes(name) &&
          (selected === undefined || selectedNames.has(name.toLowerCase())),
      );
    return [
      ...loaded.map((name) => ({ name, isUncertain: false })),
      ...others.map((name) => ({ name, isUncertain: selected === undefined })),
    ];
  } catch {
    return [];
  }
}

/** An entry that varlock can load, for some environment or some values. */
export interface PossibleEntry extends SchemaEntry {
  /** Whether only an `@import` brings it. */
  isImport?: boolean;
}

/**
 * One key for the same entry. Two links to a directory are two entries: a relative path
 * in the files there starts at the link.
 */
function entryKey({ file, directory }: SchemaEntry): string {
  return `${path.resolve(file)}\0${directory === undefined ? '' : path.resolve(directory)}`;
}

/** An entry with the files that varlock can load for it, those of every environment included. */
interface LoadableEntry {
  entry: PossibleEntry;
  files: ReadonlyArray<LoadableFile>;
}

/**
 * `entries` and all that they can import: also some of the items, with a condition, or
 * from an env file. `includedSchemas` has only what each load has as a whole.
 */
function withPossibleImports(
  entries: ReadonlyArray<PossibleEntry>,
  load: (entry: SchemaEntry) => ReadonlyArray<LoadableFile>,
): Array<LoadableEntry> {
  const result = entries.map((entry): LoadableEntry => ({ entry, files: load(entry) }));
  const keys = new Set(entries.map(entryKey));
  const addImports = (files: ReadonlyArray<SchemaText>, importedBy: ReadonlyArray<string>) => {
    for (const { file, schema } of files) {
      const source = realPath(file);
      // Through a link to a directory above, the same imports have other paths each time.
      if (importedBy.includes(source)) {
        continue;
      }
      for (const { path: target } of possibleImports(schema)) {
        const imported = { ...importedEntry(file, target), isImport: true };
        if (!keys.has(entryKey(imported))) {
          keys.add(entryKey(imported));
          const importedFiles = load(imported);
          result.push({ entry: imported, files: importedFiles });
          addImports(importedFiles, [...importedBy, source]);
        }
      }
    }
  };
  for (const { files } of result.slice()) {
    addImports(files, []);
  }
  return result;
}

/** `entries` and their imports with the files of each. `newSchema` takes the place of the file there. */
function loadableEntries(
  entries: ReadonlyArray<PossibleEntry>,
  newSchema?: SchemaText,
): Array<LoadableEntry> {
  const load = (
    { file, directory }: SchemaEntry,
    selected: ReadonlyArray<string> | undefined,
  ): Array<LoadableFile> => {
    const envFiles =
      directory === undefined
        ? []
        : loadableNames(directory, selected).map(({ name, isUncertain }) => ({
            target: path.join(directory, name),
            isUncertain,
          }));
    return [{ target: file, isUncertain: false }, ...envFiles].flatMap(
      ({ target, isUncertain }) => {
        const schema = target === newSchema?.file ? newSchema.schema : schemaText(target);
        return schema === undefined || isDisabled(schema)
          ? []
          : [{ file: target, schema, isUncertain }];
      },
    );
  };
  // One `@currentEnv` counts for all files, also from an import. The files that it selects can
  // have more imports and more values, so the next round has at least as many environments.
  let selected: ReadonlyArray<string> | undefined = [];
  for (;;) {
    const known: ReadonlyArray<string> | undefined = selected;
    const result = withPossibleImports(entries, (entry) => load(entry, known));
    selected = selectedEnvironments(result.flatMap(({ files }) => files));
    if (known === undefined || selected?.length === known.length) {
      return result;
    }
  }
}

/** A file that varlock can load. */
export interface PossibleFile extends LoadableFile {
  /** Whether only an `@import` brings it. */
  isImport: boolean;
  /** Whether another file imports it. An env file next to the schema can have an import too. */
  isImported: boolean;
}

/**
 * The files that varlock can load for `entries`, also with their imports. `newSchema` is a
 * schema that is not written yet.
 */
export function possibleFiles(
  entries: ReadonlyArray<PossibleEntry>,
  newSchema?: SchemaText,
): Array<PossibleFile> {
  const possible = new Map<string, PossibleFile>();
  // `entries` are first in the result. For a file that varlock also imports, those count.
  for (const { entry, files } of loadableEntries(entries, newSchema)) {
    for (const file of files) {
      const { isImport = false } = entry;
      const isImported = isImport && !file.isUncertain;
      const known = possible.get(file.file) ?? { ...file, isImport, isImported };
      possible.set(file.file, { ...known, isImported: known.isImported || isImported });
    }
  }
  return [...possible.values()];
}

/** An example file that varlock can load as an env file too, such as `.env.default`. */
export interface ExampleInUse {
  name: string;
  /** The environment whose env file has this name, such as `default`. */
  environment: string;
  /**
   * What loads the file: a `@currentEnv` that selects its environment now, an `@import`, or an
   * env file that is a link to it. `uncertain` for a `@currentEnv` that can select it with another
   * value, as from the shell.
   */
  use: 'selected' | 'import' | 'link' | 'uncertain';
  /** The text behind the `=` of each variable to which the file can give its value. */
  texts: ReadonlyMap<string, string>;
}

/** Whether `raw`, the text behind the `=` of an item, gives it a value. varlock takes none from `KEY=`. */
function hasValue(raw = ''): boolean {
  return readValue(raw).text !== '';
}

/** The use of an example file. `example` is its entry in the files that varlock can load. */
function exampleUse(
  example: PossibleFile | undefined,
  wasLoaded: boolean,
  isLinked: boolean,
  isUnknown: boolean,
): ExampleInUse['use'] | undefined {
  const { isImport = true, isImported = false, isUncertain = true } = example ?? {};
  if (!isImport && (!isUncertain || (!isImported && wasLoaded))) {
    return 'selected';
  }
  if (isImported) {
    return 'import';
  }
  if (isLinked) {
    return 'link';
  }
  return isUnknown ? 'uncertain' : undefined;
}

/**
 * Those of `examples` that varlock can load with the schema in `directory`. `loaded` are the
 * files of the last load.
 */
export function examplesInUse(
  directory: string,
  { examples }: EnvFiles,
  loaded: ReadonlyArray<string>,
): Array<ExampleInUse> {
  const files = possibleFiles(schemaEntries(directory));
  const canSelect = files.some(({ schema }) => setsCurrentEnv(schema));
  return examples.flatMap((name) => {
    const target = path.join(directory, name);
    const isExample = (file: string) =>
      isSamePath(file, target) && path.basename(file).toLowerCase() === name.toLowerCase();
    const isTarget = !fs.lstatSync(target).isSymbolicLink();
    const isLinked =
      isTarget && files.some(({ file }) => !isExample(file) && isSamePath(file, target));
    const example = files.find(({ file }) => isExample(file));
    const isUnknown = canSelect && SELECTABLE.test(name);
    const use = exampleUse(example, loaded.some(isExample), isLinked, isUnknown);
    if (use === undefined) {
      return [];
    }
    // An env file that sets an item itself does not take the one of its import.
    const imports = files.flatMap(({ file, schema }) => {
      const values = itemValues(schema);
      return possibleImports(schema).flatMap((entry) =>
        isExample(importedEntry(file, entry.path).file)
          ? [(key: string) => entry.canHave(key) && !hasValue(values.get(key))]
          : [],
      );
    });
    const texts = Array.from(itemValues(readText(target))).filter(
      ([key, raw]) =>
        hasValue(raw) && (use !== 'import' || imports.some((canGive) => canGive(key))),
    );
    const environment = name.replace(/^\.env\.(.+?)(?:\.local)?$/, '$1');
    return [{ name, environment, use, texts: new Map(texts) }];
  });
}

/**
 * The files in the directories of `entries`, as they are and with their imports, that
 * varlock loads only for one environment, such as `.env.production`.
 */
export function possibleEnvironmentFiles(entries: ReadonlyArray<PossibleEntry>): Array<string> {
  const files = loadableEntries(entries).flatMap((loadable) =>
    loadable.entry.directory === undefined ? [] : loadable.files,
  );
  return files.flatMap(({ file }) => {
    const environment = environmentOf(path.basename(file));
    return environment === undefined ? [] : [path.join(path.dirname(file), `.env.${environment}`)];
  });
}

/**
 * Whether `@currentEnv` always selects the environment of `entries`: in one of the schemas, in
 * a `.env` or `.env.local` next to it, or in an import that has the variable of the decorator.
 * varlock then ignores its `--env` option, and the Vite mode has no effect.
 */
export function selectsEnvironment(entries: ReadonlyArray<SchemaEntry>): boolean {
  const selects = (
    { file, directory }: SchemaEntry,
    alwaysHas: (name: string) => boolean,
    importedBy: ReadonlyArray<string>,
  ): boolean => {
    // The files of an environment come too late: varlock has selected it by then.
    const envFiles =
      directory === undefined
        ? []
        : ['.env', '.env.local'].map((name) => path.join(directory, name));
    return [file, ...envFiles].some((source) => {
      const schema = schemaText(source) ?? '';
      if (importedBy.includes(realPath(source)) || isDisabled(schema)) {
        return false;
      }
      if (setsCurrentEnv(schema) && alwaysHas(currentEnvVariable(schema) ?? '')) {
        return true;
      }
      return possibleImports(schema).some((entry) =>
        selects(
          importedEntry(source, entry.path),
          (name) => alwaysHas(name) && entry.alwaysHas(name),
          [...importedBy, realPath(source)],
        ),
      );
    });
  };
  return entries.some((entry) => selects(entry, () => true, []));
}

/** An env file that stays on this machine. */
export interface LocalEnvFile {
  file: string;
  /**
   * Each variable with its value, `undefined` for a text that varlock has to
   * resolve: a reference, a call, a list, or an object. No map when this user
   * cannot read the file.
   */
  variables: ReadonlyMap<string, string | undefined> | undefined;
}

/** The value that `raw` has without varlock. */
function plainValue(raw: string): string | undefined {
  const { text, isComputed } = readValue(raw);
  return isComputed || /^[[{]/.test(raw) ? undefined : text;
}

/**
 * The env files in `directory` that stay on this machine, of every environment:
 * the ones that Git ignores, and those with `.local` in the name. Their values
 * need no load, which can ask the user or a secret manager.
 */
export function localEnvFiles(directory: string): Array<LocalEnvFile> {
  const names = findEnvFiles(directory).loaded;
  const ignored = ignoredFiles(directory, names);
  return names.flatMap((name): Array<LocalEnvFile> => {
    if (!name.endsWith('.local') && ignored?.has(name) !== true) {
      return [];
    }
    const file = path.join(directory, name);
    if (!isRegularFile(file)) {
      return [];
    }
    try {
      const values = itemValues(fs.readFileSync(file, 'utf8'));
      return [
        { file, variables: new Map(Array.from(values, ([key, raw]) => [key, plainValue(raw)])) },
      ];
    } catch {
      return [{ file, variables: undefined }];
    }
  });
}

/** The environments that have env files of their own, in `files`. */
export function environmentsOf({ loaded }: EnvFiles): Array<string> {
  const environments = new Set(loaded.flatMap((name) => environmentOf(name) ?? []));
  return [...environments].toSorted();
}

/** What the env files of a project have. */
export interface EnvFileValues {
  /** The text behind the `=` of each variable in the files that varlock loads, by the name of the file. */
  texts: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Each variable in these files, with its values. A variable can have none. */
  values: ReadonlyMap<string, ReadonlyArray<string>>;
  /** The variables with a list or an object without quotes. varlock changes its text. */
  lists: ReadonlyArray<string>;
  /** The value of each variable in the example files, `''` for none. The first file wins. */
  examples: ReadonlyMap<string, string>;
  /** Why varlock cannot read a file, with the position. Not with text of the file. */
  problems: ReadonlyArray<string>;
  /** Why varlock read no file: it would replace a file of the user (`replacedFiles`). */
  replaced: ReadonlyArray<string>;
}

/**
 * `output` of varlock without the source lines of env files, which can have a
 * secret. varlock prints such a line and a marker below each position. The lines of
 * the schema stay, because Git has them.
 */
export function withoutSourceLines(output: string): string {
  return output.replaceAll(
    /^(📂 .*?([^/\\\n]*):\d+:\d+\n).*\n.*(?:\n|$)/gmu,
    (lines: string, position: string, name: string) =>
      name === DOTENV_SCHEMA_FILE ? lines : position,
  );
}

/** Run the varlock CLI, without the variables `without` in its environment. */
export type RunVarlock = (
  argv: ReadonlyArray<string>,
  without?: ReadonlyArray<string>,
) => Promise<RunCommandResult>;

/** An env file with its text. */
interface EnvFile {
  name: string;
  text: string;
  isExample: boolean;
}

/** An env file that varlock read alone. */
interface ReadFile extends EnvFile {
  graph: LoadedEnvGraph | undefined;
  /** Why varlock cannot read the file. */
  problem: string | undefined;
}

/** Why varlock could not read the file `name` with `text`: `reason`, and the position from its output. */
function readProblem({ name, text }: EnvFile, reason: string | undefined, stderr: string): string {
  if (text.startsWith('\uFEFF')) {
    return `${name} starts with a byte order mark. Save it as UTF-8 without one.`;
  }
  // varlock prints the source line below the position. It can have a secret.
  const [, line, column] = /📂 [^\n]*?:(\d+):(\d+)\s*$/mu.exec(stderr) ?? [];
  const position = line === undefined ? '' : `:${line}:${column}`;
  const why = reason?.replace(/^.*?Parse error: /s, '') ?? 'varlock cannot read this file.';
  // Text behind a list, a quoted text, or a call, such as `APP_TITLE=[DEV] Shop`.
  const before = text.split('\n')[Number(line) - 1]?.slice(0, Number(column) - 1) ?? '';
  const isPlainValue = /^[^#=]*=\s*(?!\s|["'`])/.test(before);
  return `${name}${position}: ${why}${isPlainValue ? ' Put the value in single quotes to keep its text.' : ''}`;
}

/**
 * An `@import` of `file`. varlock takes a path that starts with `/`, also on Windows,
 * where it is one on the current drive. `undefined` for a path that no quotes can take.
 */
function importOf(file: string): string | undefined {
  const { root } = path.parse(file);
  const target = `/${file.slice(root.length).split(path.sep).join('/')}`;
  const quote = target.includes("'") ? '"' : "'";
  return quote === '"' && /["\\$]/.test(target) ? undefined : `@import(${quote}${target}${quote})`;
}

/**
 * The file that varlock loads for the example `name`: one in `directory` that imports
 * it. varlock runs no generator of an import, such as `@generateTsTypes`, which would
 * replace the file at its `path`. A name that varlock does not load gets a copy.
 */
function exampleEntry(cwd: string, { name, text }: EnvFile, directory: string): string {
  const folder = path.join(directory, name);
  fs.mkdirSync(folder);
  let source = LOADABLE.test(name) ? importOf(path.join(cwd, name)) : undefined;
  if (source === undefined) {
    fs.writeFileSync(path.join(folder, '.env.copy'), text);
    source = '@import(./.env.copy)';
  }
  const entry = path.join(folder, '.env.example');
  fs.writeFileSync(entry, `# ${source}\n# ---\n`);
  return entry;
}

/**
 * Read an env file in `cwd` with the parser of varlock, whose CLI `load` runs. The
 * file has its own load, because a later file hides the values of an earlier one.
 */
async function readEnvFile(
  cwd: string,
  envFile: EnvFile,
  load: RunVarlock,
  directory: string,
): Promise<ReadFile> {
  const file = envFile.isExample ? exampleEntry(cwd, envFile, directory) : envFile.name;
  const argv = loadGraphArgs(undefined, '--path', file);
  let result = await load(argv);
  let graph = parseEnvGraph(result.stdout.toString('utf8'));
  if (graph?.overrideKeys !== undefined && graph.overrideKeys.length > 0) {
    // A variable of the shell wins over the file, and it can be a real secret.
    result = await load(argv, graph.overrideKeys);
    graph = parseEnvGraph(result.stdout.toString('utf8'));
  }
  const [label, ...rest] = graph?.errors?.root?.[0]?.split(': ') ?? [];
  // For a file that varlock cannot import, the label is the path of the entry.
  const isOfEntry = label?.includes(path.basename(directory)) === true && rest.length > 0;
  const reason = isOfEntry ? rest.join(': ') : graph?.errors?.root?.[0];
  const isRead = graph !== undefined && reason === undefined;
  return {
    ...envFile,
    graph,
    problem: isRead ? undefined : readProblem(envFile, reason, result.stderr.toString('utf8')),
  };
}

/** Read `files` in `cwd` with the varlock that `load` runs. */
export async function readEnvFiles(
  cwd: string,
  files: EnvFiles,
  load: RunVarlock,
): Promise<EnvFileValues> {
  const envFiles = [...files.loaded, ...files.examples].map((name) => ({
    name,
    text: readText(path.join(cwd, name)),
    isExample: files.examples.includes(name),
  }));
  const entries = envFiles.map(({ name, isExample }) => ({
    file: path.join(cwd, name),
    isImport: isExample,
  }));
  const replaced = possibleFiles(entries).flatMap((file) =>
    replacedFiles(cwd, displayRelative(file.file, cwd), file),
  );
  const read = await withTemporaryDirectory(async (directory) =>
    replaced.length > 0
      ? []
      : await Promise.all(
          envFiles.map(async (envFile) => await readEnvFile(cwd, envFile, load, directory)),
        ),
  );
  const texts = new Map<string, Map<string, string>>();
  const values = new Map<string, Array<string>>();
  const lists = new Set<string>();
  const examples = new Map<string, string>();
  for (const { name, text, isExample, graph } of read) {
    for (const [key, raw] of isExample ? [] : itemValues(text)) {
      texts.set(key, (texts.get(key) ?? new Map<string, string>()).set(name, raw));
    }
    for (const [key, item] of Object.entries(graph?.config ?? {})) {
      // `$VARLOCK_ENV` in a value makes it an item.
      if (key.startsWith('VARLOCK_')) {
        continue;
      }
      const value = loadedText(item) ?? '';
      if (isExample) {
        examples.set(key, examples.get(key) ?? value);
        continue;
      }
      values.set(key, [...(values.get(key) ?? []), ...(value === '' ? [] : [value])]);
      if (typeof item.value === 'object') {
        lists.add(key);
      }
    }
  }
  return {
    texts,
    values,
    lists: [...lists],
    examples,
    problems: read.flatMap(({ problem }) => problem ?? []),
    replaced,
  };
}
