// The project setup that `vp dotenv init` adds for the types file that varlock
// generates: TypeScript must see it, and the formatter must skip it, because
// varlock rewrites it in its own style on every load. The edits follow the
// quotes, indentation, and line breaks of each file.

import fs from 'node:fs';
import path from 'node:path';

import type { Node, ObjectProperty } from '@oxc-project/types';
import { findNodeAtLocation, parseTree } from 'jsonc-parser';
import { minimatch } from 'minimatch';

import { isString, propertyName, unwrapTypeExpression } from '../migration/ast-utils.ts';
import { OXFMT_JSON_CONFIG_FILES, OXFMT_MODULE_CONFIG_FILES } from '../migration/detector.ts';
import { readIgnorePatterns } from '../migration/ignore-patterns.ts';
import { SourceEditor } from '../migration/vitest-v5/ast.ts';
import { errorCode } from '../utils/error.ts';
import type { JsonValue } from '../utils/json-value.ts';
import { isObjectValue } from '../utils/json-value.ts';
import { appendMissingJsoncArrayItems, detectFormattingOptions } from '../utils/json.ts';
import { displayRelative, getParentDirectories, isInside } from '../utils/path.ts';
import type { OptionSource } from '../utils/tsconfig.ts';
import {
  extendedConfigs,
  findTsconfigSetting,
  includePatternCoversDotFiles,
} from '../utils/tsconfig.ts';
import { findViteConfig } from '../utils/vite-config-lookup.ts';
import type { ConfigSource } from './config-edit.ts';
import {
  afterTrailingComment,
  insertFirstEntry,
  isOtherConfigModule,
  newLineAt,
  parseConfig,
  propertyValues,
  stringLiteral,
} from './config-edit.ts';
import { packageDirectory } from './varlock.ts';

/** Write `text` to `file`. Returns `false` when this user must not write it. */
function writeIfAllowed(file: string, text: string): boolean {
  try {
    fs.writeFileSync(file, text);
    return true;
  } catch (error) {
    if (['EACCES', 'EPERM', 'EROFS'].includes(errorCode(error) ?? '')) {
      return false;
    }
    throw error;
  }
}

/**
 * Whether a tsconfig `include` entry covers `file`, a path relative to the
 * tsconfig. An entry without a wildcard can name a directory, which includes
 * every file below it. As in TypeScript, `*` and `**` skip hidden files and
 * directories, which only a segment of the entry that starts with `.` reaches.
 */
export function includeCovers(entry: string, file: string): boolean {
  // Without `dot`, minimatch skips hidden segments for wildcards as TypeScript does.
  return entryCovers(entry, file, { dot: false });
}

/** Whether a tsconfig `exclude` entry covers `file`. Its wildcards match hidden files too. */
function excludeCovers(entry: string, file: string): boolean {
  return entryCovers(entry, file, { dot: true });
}

function entryCovers(entry: string, file: string, options: { dot: boolean }): boolean {
  const pattern = entry.replace(/^\.\//, '').replace(/\/+$/, '');
  const glob = pattern === '' || pattern === '.' ? '**/*' : pattern;
  return minimatch(file, glob, options) || minimatch(file, `${glob}/**/*`, options);
}

/** `text` with `item` appended to the JSONC array at `key`, on one line when the array is. */
function appendToJsoncArray(text: string, key: string, existing: Array<unknown>, item: string) {
  const tree = parseTree(text);
  const array = tree === undefined ? undefined : findNodeAtLocation(tree, [key]);
  const end = array === undefined ? 0 : array.offset + array.length;
  if (array?.type !== 'array' || text.slice(array.offset, end).includes('\n')) {
    return appendMissingJsoncArrayItems(
      text,
      [key],
      existing,
      [item],
      detectFormattingOptions(text),
    );
  }
  const last = array.children?.at(-1);
  const literal = JSON.stringify(item);
  if (last === undefined) {
    return `${text.slice(0, array.offset)}[${literal}]${text.slice(end)}`;
  }
  const lastEnd = last.offset + last.length;
  return `${text.slice(0, lastEnd)}, ${literal}${text.slice(lastEnd)}`;
}

/** An entry that the user adds to a list of a tsconfig. */
interface TsconfigEntry {
  tsconfig: string;
  key: 'files' | 'include';
  /** The entry, relative to the tsconfig. */
  file: string;
}

export type TsconfigIncludeResult =
  /** The file was added to the `include` of `tsconfig`. */
  | { status: 'added'; tsconfig: string }
  /** The tsconfig already includes the file. */
  | { status: 'covered' }
  /** The user adds one of `entries`. There are several when Vite+ cannot tell which tsconfig has the app. */
  | { status: 'manual'; entries: ReadonlyArray<TsconfigEntry> }
  /** The user makes sure that `tsconfig` includes the file: Vite+ cannot read its `extends`. */
  | { status: 'unreadable'; tsconfig: string; file: string }
  /**
   * The user sets `include` in one of the tsconfigs, which have none, to these entries: the
   * default one does not cover the file, and a list with only the file would replace it.
   */
  | {
      status: 'no-include';
      entries: ReadonlyArray<{ tsconfig: string; include: ReadonlyArray<string> }>;
    }
  /** Vite+ cannot tell which of several other packages has code that uses the types. */
  | { status: 'other-packages' }
  /** `entry` in the `exclude` of `tsconfig` leaves the file out. */
  | { status: 'excluded'; tsconfig: string; entry: string }
  /** The project has no tsconfig. */
  | { status: 'none' };

/** The list at `key` of `tsconfig` itself, without what it inherits. */
function ownList(tsconfig: string, key: string): ReadonlyArray<JsonValue> | undefined {
  const setting = findTsconfigSetting(tsconfig, key);
  return setting !== undefined &&
    setting !== 'unreadable' &&
    setting.file === tsconfig &&
    Array.isArray(setting.value)
    ? setting.value
    : undefined;
}

/**
 * The files that `tsconfig` references, or `undefined` when it has files of its own. A file
 * in one that only has references makes `tsc -b` ask for `composite` in each of them.
 */
function referencedTsconfigs(tsconfig: string): Array<string> | undefined {
  const references = ownList(tsconfig, 'references') ?? [];
  const files = ownList(tsconfig, 'files') ?? ownList(tsconfig, 'include');
  const isSolution =
    references.length > 0 && files?.length === 0 && !ownList(tsconfig, 'include')?.length;
  if (!isSolution) {
    return undefined;
  }
  return references.flatMap((reference) => {
    const target = isObjectValue(reference) ? reference.path : undefined;
    if (typeof target !== 'string') {
      return [];
    }
    const file = path.resolve(path.dirname(tsconfig), target);
    return [file.endsWith('.json') ? file : path.join(file, 'tsconfig.json')];
  });
}

/**
 * The tsconfig files that can type-check the app in `projectDir`:
 * `tsconfig.app.json`, which Vite's templates reference from `tsconfig.json`, or
 * else `tsconfig.json`. One that only references others stands for those, and for none
 * before a tool such as Nuxt creates them.
 */
function appTsconfigs(projectDir: string): Array<string> {
  const main = ['tsconfig.app.json', 'tsconfig.json']
    .map((name) => path.join(projectDir, name))
    .find((file) => fs.existsSync(file));
  if (main === undefined) {
    return [];
  }
  const result: Array<string> = [];
  // A `for` loop over a set also visits what the loop adds, and each file once.
  const tsconfigs = new Set([main]);
  for (const tsconfig of tsconfigs) {
    const references = referencedTsconfigs(tsconfig);
    if (references === undefined) {
      result.push(tsconfig);
    }
    for (const file of references ?? []) {
      // This one has the config files of the tools.
      if (path.basename(file) !== 'tsconfig.node.json' && fs.existsSync(file)) {
        tsconfigs.add(file);
      }
    }
  }
  return result;
}

/** `file` as an entry of `tsconfig`. */
function entryFor(tsconfig: string, file: string): string {
  return path.relative(path.dirname(tsconfig), file).split(path.sep).join('/');
}

/** The `include` of a tsconfig that sets neither `include` nor `files`. */
const DEFAULT_INCLUDE = '**/*';

interface TsconfigFiles {
  include: OptionSource | undefined;
  files: OptionSource | undefined;
  /** Whether the types file is one of them. */
  hasTypes: boolean;
  /** The entry of `exclude` that leaves the types file out, with its tsconfig. */
  excludedBy: { file: string; entry: string } | undefined;
}

/** The files of `tsconfig`, also from its `extends`, or `undefined` when Vite+ cannot read them. */
function readTsconfigFiles(tsconfig: string, typesPath: string): TsconfigFiles | undefined {
  const include = findTsconfigSetting(tsconfig, 'include');
  const files = findTsconfigSetting(tsconfig, 'files');
  if (include === 'unreadable' || files === 'unreadable') {
    return undefined;
  }
  const findEntry = (
    setting: OptionSource | undefined,
    covers: (entry: string, target: string) => boolean,
  ) =>
    setting === undefined || !Array.isArray(setting.value)
      ? undefined
      : setting.value
          .values()
          .filter((entry) => typeof entry === 'string')
          .find((entry) => {
            // A base uses it for the directory of the tsconfig that extends the base.
            const inProject = /^\$\{configDir\}(?:\/|$)/.exec(entry)?.[0];
            return inProject === undefined
              ? covers(entry, entryFor(setting.file, typesPath))
              : covers(entry.slice(inProject.length), entryFor(tsconfig, typesPath));
          });
  const setting = findTsconfigSetting(tsconfig, 'exclude');
  const exclude = setting === 'unreadable' ? undefined : setting;
  const entry = findEntry(exclude, excludeCovers);
  const excludedBy =
    exclude === undefined || entry === undefined ? undefined : { file: exclude.file, entry };
  // The default `include` skips a file with a hidden segment, and one above the tsconfig.
  const isInDefault =
    include === undefined &&
    files === undefined &&
    isInside(path.dirname(tsconfig), typesPath) &&
    !includePatternCoversDotFiles(entryFor(tsconfig, typesPath));
  return {
    include,
    files,
    hasTypes:
      findEntry(files, isSamePath) !== undefined ||
      (excludedBy === undefined &&
        (isInDefault || findEntry(include, includeCovers) !== undefined)),
    excludedBy,
  };
}

/**
 * Add `typesFile` to the `include` of the tsconfig that type-checks the app in
 * `projectDir`. `apps` has the directories of other apps, which get their own check. The
 * tsconfig of another package counts only when it is the only one.
 *
 * A tsconfig without `include` and `files`, also in its `extends`, covers every
 * file below it outside hidden directories. An `include` that it inherits stays: its own
 * `files` adds a file to that one, and an `include` would replace it.
 */
export function includeInTsconfig(
  cwd: string,
  typesFile: string,
  projectDir: string = cwd,
  apps: ReadonlyArray<string> = [],
): TsconfigIncludeResult {
  const typesPath = path.resolve(cwd, typesFile);
  const all = appTsconfigs(projectDir);
  if (all.length === 0) {
    return { status: 'none' };
  }
  const appsBelow = apps.filter((app) => isInside(projectDir, app));
  const isOfOthers = (config: string) => {
    const owner = packageDirectory(path.dirname(config));
    return (
      appsBelow.some((app) => isInside(app, config)) ||
      (owner !== packageDirectory(projectDir) && fs.existsSync(path.join(owner, 'package.json')))
    );
  };
  const own = all.filter((config) => !isOfOthers(config));
  // Without an app, one of the other packages can be the one that reads the env files.
  const tsconfigs = own.length === 0 && appsBelow.length === 0 ? all : own;
  if (
    tsconfigs.length === 0 ||
    tsconfigs.some((config) => readTsconfigFiles(config, typesPath)?.hasTypes === true)
  ) {
    return { status: 'covered' };
  }
  if (own.length === 0 && tsconfigs.length > 1) {
    return { status: 'other-packages' };
  }
  if (tsconfigs.length === 1) {
    return includeInOne(cwd, typesPath, tsconfigs[0]);
  }
  const entries = tsconfigs.flatMap((config): Array<TsconfigEntry> => {
    const settings = readTsconfigFiles(config, typesPath);
    // In a tsconfig without a list, an entry alone would take the place of all its files.
    if (settings !== undefined && (settings.include ?? settings.files) === undefined) {
      return [];
    }
    const inherits = settings?.include !== undefined && settings.include.file !== config;
    const key = inherits ? 'files' : 'include';
    return [{ tsconfig: displayRelative(config, cwd), key, file: entryFor(config, typesPath) }];
  });
  return entries.length === 0
    ? {
        status: 'no-include',
        entries: tsconfigs.map((config) => defaultList(cwd, typesPath, config)),
      }
    : { status: 'manual', entries };
}

/**
 * Add `typesFile` to the tsconfigs that extend `tsconfig.app.json` in `projectDir` with a list
 * of their own, such as the `tsconfig.vitest.json` of create-vue. Tests import code of the app.
 */
export function includeInTestTsconfigs(
  cwd: string,
  typesFile: string,
  projectDir: string = cwd,
): Array<TsconfigIncludeResult> {
  const typesPath = path.resolve(cwd, typesFile);
  const app = path.resolve(projectDir, 'tsconfig.app.json');
  const tsconfigs = referencedTsconfigs(path.resolve(projectDir, 'tsconfig.json')) ?? [];
  return tsconfigs
    .filter(
      (file) =>
        // This one has the config files of the tools.
        path.basename(file) !== 'tsconfig.node.json' &&
        fs.existsSync(file) &&
        extendedConfigs(file).includes(app) &&
        (ownList(file, 'include') ?? ownList(file, 'files')) !== undefined &&
        readTsconfigFiles(file, typesPath)?.hasTypes !== true,
    )
    .map((file) => includeInOne(cwd, typesPath, file));
}

/** The default `include` of `tsconfig`, with the file at `typesPath`. */
function defaultList(cwd: string, typesPath: string, tsconfig: string) {
  return {
    tsconfig: displayRelative(tsconfig, cwd),
    include: [DEFAULT_INCLUDE, entryFor(tsconfig, typesPath)],
  };
}

/** Add the file at `typesPath` to `tsconfig`, which does not have it yet. */
function includeInOne(cwd: string, typesPath: string, tsconfig: string): TsconfigIncludeResult {
  const nameOf = (config: string) => displayRelative(config, cwd);
  const file = entryFor(tsconfig, typesPath);
  const name = nameOf(tsconfig);
  const settings = readTsconfigFiles(tsconfig, typesPath);
  if (settings === undefined) {
    return { status: 'unreadable', tsconfig: name, file };
  }
  const { include, files, excludedBy } = settings;
  if (excludedBy !== undefined) {
    return {
      status: 'excluded',
      tsconfig: nameOf(excludedBy.file),
      entry: excludedBy.entry,
    };
  }
  if (include === undefined) {
    if (files === undefined) {
      return { status: 'no-include', entries: [defaultList(cwd, typesPath, tsconfig)] };
    }
    const entry = entryFor(files.file, typesPath);
    return {
      status: 'manual',
      entries: [{ tsconfig: nameOf(files.file), key: 'files', file: entry }],
    };
  }
  if (include.file !== tsconfig || !Array.isArray(include.value)) {
    return { status: 'manual', entries: [{ tsconfig: name, key: 'files', file }] };
  }
  const text = fs.readFileSync(tsconfig, 'utf8');
  return writeIfAllowed(tsconfig, appendToJsoncArray(text, 'include', include.value, file))
    ? { status: 'added', tsconfig: name }
    : { status: 'manual', entries: [{ tsconfig: name, key: 'include', file }] };
}

/** Whether `entry` of `files` in a tsconfig names `file`. */
function isSamePath(entry: string, file: string): boolean {
  return path.posix.normalize(entry) === file;
}

/** The directories above `file`, such as `a` and `a/b` for `a/b/c.ts`. */
function parentDirectories(file: string): Array<string> {
  const parts = file.split('/');
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

/**
 * Whether the `.gitignore` style `pattern` matches `file` or a directory
 * above it. A pattern with a `/` before its end is anchored to the root, one
 * without matches at any depth, and one that ends in `/` matches directories
 * only.
 */
function ignorePatternMatches(pattern: string, file: string): boolean {
  const directoryOnly = pattern.endsWith('/');
  const trimmed = pattern.replace(/\/+$/, '');
  const anchored = trimmed.includes('/');
  const glob = trimmed.replace(/^\//, '');
  if (glob === '') {
    return false;
  }
  const candidates = directoryOnly ? parentDirectories(file) : [file, ...parentDirectories(file)];
  return candidates.some((candidate) =>
    minimatch(candidate, glob, { dot: true, matchBase: !anchored, noext: true }),
  );
}

/**
 * Whether formatter ignore patterns, which work like `.gitignore` lines,
 * ignore `file`, a path relative to the root: the last pattern that matches
 * decides, and a `!` pattern includes the file again.
 */
export function ignoresFile(patterns: ReadonlyArray<string>, file: string): boolean {
  let ignored = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (ignorePatternMatches(negated ? pattern.slice(1) : pattern, file)) {
      ignored = !negated;
    }
  }
  return ignored;
}

/** Whether the file imports `defineConfig` from a module that `isModule` accepts. */
function importsDefineConfig(
  body: ConfigSource['body'],
  isModule: (module: string) => boolean,
): boolean {
  return body.some(
    (statement) =>
      statement.type === 'ImportDeclaration' &&
      isModule(statement.source.value) &&
      statement.specifiers.some(
        (specifier) =>
          specifier.type === 'ImportSpecifier' &&
          specifier.imported.type === 'Identifier' &&
          specifier.imported.name === 'defineConfig',
      ),
  );
}

/**
 * Whether `type` is a reference to a type that the file imports from
 * `vite-plus`: `UserConfig` after `import type { UserConfig } from
 * 'vite-plus'`, or `vp.UserConfig` after `import type * as vp from
 * 'vite-plus'`. An alias, an intersection, or a global type is not: Vite+
 * cannot tell if it accepts `fmt`.
 */
function isVitePlusType(type: Node, body: ConfigSource['body']): boolean {
  if (type.type !== 'TSTypeReference') {
    return false;
  }
  const name = type.typeName;
  const local = name.type === 'TSQualifiedName' ? name.left : name;
  if (local.type !== 'Identifier') {
    return false;
  }
  const kind = name.type === 'TSQualifiedName' ? 'ImportNamespaceSpecifier' : 'ImportSpecifier';
  return body.some(
    (statement) =>
      statement.type === 'ImportDeclaration' &&
      statement.source.value === 'vite-plus' &&
      statement.specifiers.some(
        (specifier) => specifier.type === kind && specifier.local.name === local.name,
      ),
  );
}

/**
 * Whether the config has a type that can reject `fmt`: a `defineConfig` from
 * another module than `vite-plus`, or `satisfies` with a type that is not
 * imported from `vite-plus`. The config types of `vite` have no `fmt`, so
 * TypeScript reports the new key in a project that does not load the types
 * of `vite-plus`.
 */
function hasOtherConfigTypes({ body, satisfiesTypes }: ConfigSource): boolean {
  return (
    importsDefineConfig(body, (module) => module !== 'vite-plus') ||
    satisfiesTypes.some((type) => !isVitePlusType(type, body))
  );
}

/**
 * Whether the Vite config in `source` needs a `defineConfig` or a config type from
 * `vite-plus` before it can have `fmt`. A `defineConfig` from a module of the
 * user can accept `fmt` already.
 */
export function needsVitePlusTypes(file: string, source: string): boolean {
  const { body, satisfiesTypes } = parseConfig(file, source);
  return (
    importsDefineConfig(body, isOtherConfigModule) ||
    satisfiesTypes.some((type) => !isVitePlusType(type, body))
  );
}

/**
 * Insert `value` into the `fmt.ignorePatterns` of the Vite config in
 * `source`. A config without `fmt` gets the key. Returns the new source, the
 * unchanged source when a pattern already covers `value`, or `undefined` when
 * the config has no single `fmt` object literal to edit, or a shape where
 * the edit could break it: config types that can reject `fmt`
 * (`hasOtherConfigTypes`), or a spread that can bring its own `fmt`.
 */
export function addFmtIgnorePattern(
  file: string,
  source: string,
  value: string,
): string | undefined {
  const config = parseConfig(file, source);
  const updated = withFmtIgnorePattern(config, source, value);
  // A config that already ignores the file needs no edit, whatever its types.
  return updated !== undefined && updated !== source && hasOtherConfigTypes(config)
    ? undefined
    : updated;
}

function withFmtIgnorePattern(
  { objects, comments, quote }: ConfigSource,
  source: string,
  value: string,
): string | undefined {
  const fmtValues = propertyValues(objects, 'fmt');
  const literal = stringLiteral(value, quote);
  if (fmtValues.length === 0) {
    // A spread can bring its own `fmt`, which would replace the new key.
    return objects.length === 1 &&
      objects[0].properties.every((property) => property.type !== 'SpreadElement')
      ? insertFirstEntry(source, objects[0], `fmt: { ignorePatterns: [${literal}] }`, comments)
      : undefined;
  }
  const [fmt] = fmtValues;
  if (fmtValues.length !== 1 || fmt?.type !== 'ObjectExpression') {
    return undefined;
  }
  const ignorePatterns = fmt.properties.find(
    (property): property is ObjectProperty =>
      property.type === 'Property' && propertyName(property.key) === 'ignorePatterns',
  );
  if (ignorePatterns === undefined) {
    // A spread can bring its own `ignorePatterns`, which a new key would replace.
    return fmt.properties.some((property) => property.type === 'SpreadElement')
      ? undefined
      : insertFirstEntry(source, fmt, `ignorePatterns: [${literal}]`, comments);
  }
  const array = ignorePatterns.value;
  if (array.type !== 'ArrayExpression') {
    return undefined;
  }
  const patterns = array.elements.flatMap((element) => (isString(element) ? [element.value] : []));
  if (ignoresFile(patterns, value)) {
    return source;
  }
  const insert = (offset: number, text: string) =>
    source.slice(0, offset) + text + source.slice(offset);
  const last = array.elements.at(-1);
  if (!last) {
    return insertFirstEntry(source, array, literal, comments);
  }
  const afterLast = source.slice(last.end, array.end - 1);
  const trailingComma = /^\s*,/.exec(afterLast);
  if (source.slice(array.start, last.start).includes('\n')) {
    // The new line goes after a comment at the end of the last line, which
    // belongs to the last pattern.
    const newLine = newLineAt(source, last.start);
    if (trailingComma) {
      const end = afterTrailingComment(source, last.end + trailingComma[0].length, comments);
      return insert(end, `${newLine}${literal},`);
    }
    const end = afterTrailingComment(source, last.end, comments);
    return `${source.slice(0, last.end)},${source.slice(last.end, end)}${newLine}${literal}${source.slice(end)}`;
  }
  return insert(last.end, `, ${literal}`);
}

/** The configs that `oxfmt` reads without Vite+. */
const OXFMT_CONFIG_FILES = [...OXFMT_JSON_CONFIG_FILES, ...OXFMT_MODULE_CONFIG_FILES];

/** The Oxfmt config whose default export is the value of `node` in the config `file`. */
function importedOxfmtConfig(editor: SourceEditor, file: string, node: Node): string | undefined {
  const value = unwrapTypeExpression(node);
  if (value.type === 'ObjectExpression') {
    const spreads = value.properties.filter((property) => property.type === 'SpreadElement');
    const hasPatterns = value.properties.some(
      (property) => property.type === 'Property' && propertyName(property.key) === 'ignorePatterns',
    );
    return spreads.length === 1 && !hasPatterns
      ? importedOxfmtConfig(editor, file, spreads[0].argument)
      : undefined;
  }
  const binding = editor.binding(value);
  const declaration = binding?.declaration;
  if (binding?.constant && declaration?.type === 'VariableDeclarator' && declaration.init) {
    return importedOxfmtConfig(editor, file, declaration.init);
  }
  const parent = declaration && editor.parent(declaration);
  if (declaration?.type !== 'ImportDefaultSpecifier' || parent?.type !== 'ImportDeclaration') {
    return undefined;
  }
  const target = path.resolve(path.dirname(file), parent.source.value);
  return OXFMT_CONFIG_FILES.map((name) => path.join(path.dirname(target), name)).find(
    (config) =>
      [config, config.replace(/ts$/, 'js'), config.replace(/\.m?ts$/, '')].includes(target) &&
      fs.existsSync(config),
  );
}

/** The Oxfmt config from which the Vite config in `source` takes `fmt`, as `vp migrate` writes it. */
function oxfmtConfigOf(file: string, source: string): string | undefined {
  const editor = new SourceEditor(file, source);
  const values = propertyValues(parseConfig(file, source, editor).objects, 'fmt');
  // A config function has one value for each `return`.
  const configs = new Set(values.map((value) => importedOxfmtConfig(editor, file, value)));
  return configs.size === 1 ? [...configs][0] : undefined;
}

export type FormatterIgnoreResult =
  /** The pattern was added to `configFile`. */
  | { status: 'added'; configFile: string }
  /** `configFile` already ignores the file. */
  | { status: 'present'; configFile: string }
  /**
   * The user adds `pattern` to `configFile`, which Vite+ could not edit or
   * must not edit. With `reason`, the config has types that can reject `fmt`.
   */
  | { status: 'manual'; configFile: string; pattern: string; reason?: 'other-config-types' }
  /** The user adds `pattern` to `configFile`, an Oxfmt config that the Vite config imports. */
  | { status: 'imported'; configFile: string; pattern: string }
  /** The workspace root has no Vite config, in which `pattern` would go. */
  | { status: 'no-config'; configFile: string; pattern: string }
  /** Vite+ could not find the workspace root, whose config holds the setting. */
  | { status: 'unknown-root' }
  /** The file is outside the workspace root, where the formatter does not look. */
  | { status: 'outside-root' };

/**
 * Add `typesFile`, a path from `cwd`, to `fmt.ignorePatterns` in the Vite
 * config of `projectDir`.
 *
 * In a workspace package, the pattern goes into the root config: `vp check`
 * reads `fmt` from it, and a `fmt` block in the package would replace the
 * root settings in `vp fmt` there. `workspaceRoot` is `null` when the root is
 * unknown.
 */
export function ignoreInFormatter(
  cwd: string,
  typesFile: string,
  projectDir: string = cwd,
  workspaceRoot: string | null = projectDir,
): FormatterIgnoreResult {
  if (workspaceRoot === null) {
    return { status: 'unknown-root' };
  }
  const root = path.resolve(workspaceRoot);
  const configPath = findViteConfig(root);
  const configFile = path.relative(cwd, configPath ?? path.join(root, 'vite.config.ts'));
  const pattern = path.relative(root, path.resolve(cwd, typesFile)).split(path.sep).join('/');
  // The formatter rejects `..` in `ignorePatterns`.
  if (!isInside(root, path.resolve(cwd, typesFile))) {
    return { status: 'outside-root' };
  }
  if (configPath === undefined) {
    return { status: 'no-config', configFile, pattern };
  }
  const source = fs.readFileSync(configPath, 'utf8');
  let updated: string | undefined;
  let imported: string | undefined;
  let otherTypes = false;
  try {
    updated = addFmtIgnorePattern(configPath, source, pattern);
    imported = updated === undefined ? oxfmtConfigOf(configPath, source) : undefined;
    otherTypes = updated === undefined && needsVitePlusTypes(configPath, source);
  } catch {
    updated = undefined;
  }
  if (updated === source || (imported && ignoresFile(readIgnorePatterns(imported), pattern))) {
    return { status: 'present', configFile };
  }
  if (imported) {
    return { status: 'imported', configFile: displayRelative(imported, cwd), pattern };
  }
  if (otherTypes) {
    return { status: 'manual', configFile, pattern, reason: 'other-config-types' };
  }
  return updated !== undefined && writeIfAllowed(configPath, updated)
    ? { status: 'added', configFile }
    : { status: 'manual', configFile, pattern };
}

/**
 * The config of Oxfmt itself that has no entry for `typesFile`, a path from `cwd`, and that entry.
 * Without Vite+, `oxfmt` reads the nearest of these files for each file, and not the Vite config.
 */
export function missingOxfmtIgnore(
  cwd: string,
  typesFile: string,
): { configFile: string; pattern: string } | undefined {
  const typesPath = path.resolve(cwd, typesFile);
  const config = getParentDirectories(path.dirname(typesPath))
    .flatMap((directory) => OXFMT_CONFIG_FILES.map((name) => path.join(directory, name)))
    .find((file) => fs.existsSync(file));
  if (config === undefined) {
    return undefined;
  }
  const pattern = displayRelative(typesPath, path.dirname(config));
  return ignoresFile(readIgnorePatterns(config), pattern)
    ? undefined
    : { configFile: displayRelative(config, cwd), pattern };
}
