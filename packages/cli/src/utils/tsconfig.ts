import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { styleText } from 'node:util';

import { log } from '@voidzero-dev/vite-plus-prompts';
import type { ParseError } from 'jsonc-parser';
import { applyEdits, modify, parse as parseJsonc } from 'jsonc-parser';
import { Minimatch } from 'minimatch';

import vitestV5EntryPoints from '../vitest-v5-entry-points.json' with { type: 'json' };
import { confirm } from './cli-prompts.ts';
import { getVpCommand, runCommandSilently } from './command.ts';
import { BASEURL_TSCONFIG_FIX_PACKAGE, createBaseUrlTsconfigFixArgs } from './constants.ts';
import type { JsonObject, JsonValue } from './json-value.ts';
import { isJsonObject, isObjectValue } from './json-value.ts';
import { applyJsoncEdit, detectFormattingOptions } from './json.ts';
import { hasOwnKey } from './object.ts';
import { displayRelative } from './path.ts';

function parseCompilerOptions(text: string): JsonObject | undefined {
  const parsed: unknown = parseJsonc(text);
  return isJsonObject(parsed) && isObjectValue(parsed.compilerOptions)
    ? parsed.compilerOptions
    : undefined;
}

export type BaseUrlFixStatus = 'not-needed' | 'fixed' | 'declined' | 'failed';

/**
 * Check if tsconfig.json has compilerOptions.baseUrl set.
 * Oxlint's TypeScript 7 backend does not support baseUrl,
 * so typeAware/typeCheck must be disabled when it is present.
 */
export function hasBaseUrlInTsconfigFile(filePath: string): boolean {
  try {
    const options = parseCompilerOptions(fs.readFileSync(filePath, 'utf8'));
    return options?.baseUrl !== undefined && options.baseUrl !== null;
  } catch {
    return false;
  }
}

export const TSCONFIG_FILE_RE = /^tsconfig(\.[\w-]+)?\.json$/i;
/** Also matches the names of configs that only a script selects, such as `tsconfig.unit.test.json`. */
export const ANY_TSCONFIG_FILE_RE = /[jt]sconfig.*\.json$/i;

export function findTsconfigFiles(projectPath: string): Array<string> {
  try {
    const entries = fs.readdirSync(projectPath);
    return entries
      .filter((name) => TSCONFIG_FILE_RE.test(name))
      .map((name) => path.join(projectPath, name));
  } catch {
    return [];
  }
}

/** Collect project references first. TypeScript does not inherit references through extends. */
export function findReferencedTsconfigFiles(projectPath: string): Array<string> {
  const roots = findTsconfigFiles(projectPath);
  if (roots.length === 0) {
    return [];
  }
  const root = fs.realpathSync(projectPath);
  const projects = new Set(roots.map((file) => path.join(root, path.basename(file))));
  const bases = new Set<string>();
  const configs = new Set<string>();
  for (const files of [projects, bases]) {
    for (const file of files) {
      if (configs.has(file) || !isPackageConfig(root, file)) {
        continue;
      }
      configs.add(file);
      const config = readTsconfig(file);
      if (!config) {
        continue;
      }
      if (files === projects) {
        for (const target of referencedConfigs(config, file)) {
          projects.add(target);
        }
      }
      for (const specifier of [config.extends].flat()) {
        if (typeof specifier === 'string' && isLocalExtends(specifier)) {
          const base = resolveExtends(specifier, file);
          if (base) {
            bases.add(base);
          }
        }
      }
    }
  }
  return [...configs];
}

function referencedConfigs(config: JsonObject, file: string): Array<string> {
  const targets: Array<string> = [];
  if (Array.isArray(config.references)) {
    for (const ref of config.references) {
      if (isObjectValue(ref) && typeof ref.path === 'string') {
        const target = path.resolve(path.dirname(file), ref.path.replaceAll('\\', '/'));
        targets.push(target.endsWith('.json') ? target : path.join(target, 'tsconfig.json'));
      }
    }
  }
  return targets;
}

function isPackageConfig(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  const parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts[0] === '..' || parts.includes('node_modules')) {
    return false;
  }
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return false;
    }
  }
  try {
    const target = fs.realpathSync(file);
    if (target === file) {
      return fs.statSync(file).isFile();
    }
    // Follow file links within the package, but avoid cycles through linked directories.
    const parent = path.dirname(file);
    return fs.realpathSync(parent) === parent && isPackageConfig(root, target);
  } catch {
    return false;
  }
}

/** The value of `field`, which a project can get from a base, and the file that sets it. */
function readTsconfigField(tsconfigPath: string, field: string): OptionSource | undefined {
  return readTsconfigOption(tsconfigPath, field, (tsconfig) => tsconfig);
}

/** Resolve a path in a tsconfig. A base can use `${configDir}` for the directory of the project. */
function resolveTsconfigPath(tsconfigPath: string, { file }: OptionSource, value: string): string {
  const [, inProject] = /^\$\{configDir\}[/\\]?(.*)$/.exec(value) ?? [];
  return inProject === undefined
    ? path.resolve(path.dirname(file), value)
    : path.resolve(path.dirname(tsconfigPath), inProject);
}

function matchesTsconfigList(tsconfigPath: string, field: string, file: string): boolean {
  return readTsconfigList(tsconfigPath, field)(file);
}

/** Tells whether an entry of a list, such as `include`, covers a file. */
function readTsconfigList(tsconfigPath: string, field: string): (file: string) => boolean {
  const list = readTsconfigField(tsconfigPath, field);
  if (!Array.isArray(list?.value)) {
    return () => false;
  }
  const entries = list.value
    .filter((entry) => typeof entry === 'string')
    .map((entry) => {
      const from = path.dirname(entry.startsWith('${configDir}') ? tsconfigPath : list.file);
      const { prefix, covers } = compileListEntry(entry);
      return { from, prefix: path.join(from, prefix), covers };
    });
  return (file) =>
    entries.some(
      ({ from, prefix, covers }) =>
        file.startsWith(prefix) && covers(path.relative(from, file).replaceAll('\\', '/')),
    );
}

/** Whether an entry of `files`, `include`, or `exclude` covers the file at a relative path. */
function coversFile(entry: string, relativePath: string): boolean {
  return compileListEntry(entry).covers(relativePath);
}

/** `prefix` is the start of the entry without wildcards. Its check is faster than `covers`. */
function compileListEntry(entry: string): {
  prefix: string;
  covers: (relativePath: string) => boolean;
} {
  // `.` names the directory of the config itself.
  const pattern = entry.replaceAll(/^(?:\$\{configDir\}|\.)(?:\/|$)|\/$/g, '') || '**';
  // An entry can name a directory.
  const globs = [pattern, `${pattern}/**`].map((glob) => new Minimatch(glob, { dot: true }));
  return {
    prefix: /^[^*?{}[\]()!+@\\]*/.exec(pattern)?.[0] ?? '',
    covers: (relativePath) => globs.some((glob) => glob.match(relativePath)),
  };
}

/** Whether `files`, `include`, and `exclude` make the file a root of the project. */
function isInProject(tsconfigPath: string, file: string): boolean {
  return readProject(tsconfigPath).covers(file);
}

/** The files that a tsconfig makes roots of its project. */
export interface TypeScriptProject {
  tsconfigPath: string;
  /** It has `files` or `include`. Without them, it covers its directory. */
  hasLists: boolean;
  covers: (file: string) => boolean;
}

function readProject(tsconfigPath: string): TypeScriptProject {
  const hasLists = ['files', 'include'].some((field) => readTsconfigField(tsconfigPath, field));
  const [isListed, isIncluded, isExcluded] = ['files', 'include', 'exclude'].map((field) =>
    readTsconfigList(tsconfigPath, field),
  );
  const covers = (file: string) =>
    isListed(file) ||
    ((hasLists ? isIncluded(file) : isInside(path.dirname(tsconfigPath), file)) &&
      !isExcluded(file));
  return { tsconfigPath, hasLists, covers };
}

/**
 * The projects of these configs and of the configs that they reference. A config without lists
 * that others extend is only a base, unless it has the default name.
 */
export function readTypeScriptProjects(tsconfigPaths: Iterable<string>): Array<TypeScriptProject> {
  const configs = withReferencedConfigs(tsconfigPaths);
  const bases = new Set(Array.from(configs).flatMap(extendedConfigs));
  return Array.from(configs, readProject).filter(
    ({ tsconfigPath, hasLists }) =>
      hasLists ||
      !bases.has(tsconfigPath) ||
      ['tsconfig.json', 'jsconfig.json'].includes(path.basename(tsconfigPath)),
  );
}

/** Add the configs that these reference. They can have any name. */
export function withReferencedConfigs(tsconfigPaths: Iterable<string>): Set<string> {
  const configs = new Set(tsconfigPaths);
  for (const file of configs) {
    for (const target of referencedConfigs(readTsconfig(file) ?? {}, file)) {
      if (fs.existsSync(target)) {
        configs.add(target);
      }
    }
  }
  return configs;
}

function extendedConfigs(tsconfigPath: string): Array<string> {
  return [readTsconfig(tsconfigPath)?.extends].flat().flatMap((specifier) => {
    const base =
      typeof specifier === 'string' ? resolveExtends(specifier, tsconfigPath) : undefined;
    return base ?? [];
  });
}

function isInside(dir: string, file: string): boolean {
  const relative = path.relative(dir, file);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

/** The directory that must contain the source files of a project, if it has one. */
function findSourceRoot(tsconfigPath: string): string | undefined {
  const rootDir = readTsconfigOption(tsconfigPath, 'rootDir');
  if (typeof rootDir?.value === 'string') {
    return resolveTsconfigPath(tsconfigPath, rootDir, rootDir.value);
  }
  // These options need a root directory, and its default is the directory of the project.
  return ['outDir', 'declarationDir', 'mapRoot', 'sourceRoot'].some(
    (option) => typeof readTsconfigOption(tsconfigPath, option)?.value === 'string',
  )
    ? path.dirname(tsconfigPath)
    : undefined;
}

/**
 * TypeScript files, and for each file an import in it that ends with a TypeScript extension.
 * The first file imports the others.
 */
export type TypeScriptModules = ReadonlyMap<string, string | undefined>;

/** The configs of these packages, split by whether they check `importer`. */
function findConfigs(
  packageDirs: ReadonlyArray<string>,
  importer: string,
): { projects: Array<string>; others: Array<string> } {
  const file = path.join(fs.realpathSync(path.dirname(importer)), path.basename(importer));
  const configs = [...new Set(packageDirs.flatMap(findReferencedTsconfigFiles))];
  const projects = configs.filter((tsconfigPath) => isInProject(tsconfigPath, file));
  return { projects, others: configs.filter((tsconfigPath) => !projects.includes(tsconfigPath)) };
}

/** The list of this config that `includeInCompositeProjects` extends. */
function findExtendableList(tsconfigPath: string): string | undefined {
  const config = readTsconfig(tsconfigPath);
  return readTsconfigBooleanOption(tsconfigPath, 'composite')
    ? ['include', 'files'].find((field) => Array.isArray(config?.[field]))
    : undefined;
}

/**
 * Find a project that fails if `importer` starts to import these modules, and the reason.
 * A project that already checks the first module gets no new files.
 */
export function findImportProblem(
  packageDirs: ReadonlyArray<string>,
  importer: string,
  modules: TypeScriptModules,
): { tsconfigPath: string; reason: string } | undefined {
  const files = [...modules.keys()];
  const { projects } = findConfigs(packageDirs, importer);
  for (const tsconfigPath of projects) {
    if (isInProject(tsconfigPath, files[0])) {
      continue;
    }
    const added = files.filter((file) => !isInProject(tsconfigPath, file));
    const sourceRoot = findSourceRoot(tsconfigPath);
    const outside =
      sourceRoot && added.find((file) => !file.endsWith('.json') && !isInside(sourceRoot, file));
    if (outside) {
      return {
        tsconfigPath,
        reason: `TS6059: ${displayRelative(outside)} is outside its root directory`,
      };
    }
    const allowsExtensions = ['allowImportingTsExtensions', 'rewriteRelativeImportExtensions'].some(
      (option) => readTsconfigBooleanOption(tsconfigPath, option),
    );
    const specifier = added.map((file) => modules.get(file)).find((name) => name !== undefined);
    if (specifier !== undefined && !allowsExtensions) {
      return { tsconfigPath, reason: `TS5097: it does not allow the import of '${specifier}'` };
    }
    // The project can get its list from a base.
    const isExtendable = ['include', 'files'].some((field) => {
      const owner = readTsconfigField(tsconfigPath, field)?.file;
      return owner && projects.includes(owner) && findExtendableList(owner) === field;
    });
    const unlisted = isExtendable
      ? added.find((file) => matchesTsconfigList(tsconfigPath, 'exclude', file))
      : added[0];
    if (unlisted && readTsconfigBooleanOption(tsconfigPath, 'composite')) {
      return {
        tsconfigPath,
        reason: `TS6307: migration cannot add ${displayRelative(unlisted)} to its files`,
      };
    }
  }
  return undefined;
}

/**
 * List these modules in each composite project that checks `importer`. TypeScript reports TS6307
 * if a file of such a project imports a file outside its list.
 */
export function includeInCompositeProjects(
  packageDirs: ReadonlyArray<string>,
  importer: string,
  modules: TypeScriptModules,
): void {
  const files = [...modules.keys()];
  const missingIn = (tsconfigPath: string) =>
    files.filter((file) => !isInProject(tsconfigPath, file));
  const { projects, others } = findConfigs(packageDirs, importer);
  const missingInOthers = new Map(others.map((config) => [config, missingIn(config)]));
  for (const tsconfigPath of projects) {
    const field = findExtendableList(tsconfigPath);
    if (field) {
      addToTsconfigList(tsconfigPath, field, missingIn(tsconfigPath));
    }
  }
  // A build config can inherit the list and exclude the importer. Exclude its imports too.
  for (const [tsconfigPath, missing] of missingInOthers) {
    if (Array.isArray(readTsconfig(tsconfigPath)?.exclude)) {
      const added = missing.filter((file) => isInProject(tsconfigPath, file));
      addToTsconfigList(tsconfigPath, 'exclude', added);
    }
  }
}

function addToTsconfigList(
  tsconfigPath: string,
  field: string,
  files: ReadonlyArray<string>,
): void {
  if (!files.length) {
    return;
  }
  let text = fs.readFileSync(tsconfigPath, 'utf8');
  for (const file of files) {
    const entry = path.relative(path.dirname(tsconfigPath), file).replaceAll('\\', '/');
    const edits = modify(text, [field, -1], entry, {
      formattingOptions: { insertSpaces: true, tabSize: 2 },
      isArrayInsertion: true,
    });
    text = applyEdits(text, edits);
  }
  fs.writeFileSync(tsconfigPath, text);
}

/**
 * Update the lists of a tsconfig that cover the config file `from`, so that they cover `to`,
 * the config file that the project uses instead. Otherwise a project that checks only `from`
 * has no files, and TypeScript reports TS18003.
 *
 * TypeScript reads a JavaScript file only with `allowJs`. That option also applies to the other
 * files, so an `include` list with more than config files does not get it. A `files` list always
 * gets it, because TypeScript reports TS6504 for a JavaScript file in `files`.
 */
export function replaceFileInTsconfig(tsconfigPath: string, from: string, to: string): void {
  const config = readTsconfig(tsconfigPath);
  if (!config) {
    return;
  }
  const original = fs.readFileSync(tsconfigPath, 'utf8');
  const formattingOptions = detectFormattingOptions(original);
  const [oldPath, newPath] = [from, to].map((file) =>
    path.relative(path.dirname(tsconfigPath), file).replaceAll('\\', '/'),
  );
  const lacksAllowJs =
    /\.[cm]?js$/.test(to) &&
    !['allowJs', 'checkJs'].some((option) => readTsconfigBooleanOption(tsconfigPath, option));

  // The output of a JavaScript file next to its source would replace the source (TS5055).
  const writesNextToSource =
    !['noEmit', 'emitDeclarationOnly'].some((option) =>
      readTsconfigBooleanOption(tsconfigPath, option),
    ) && !readTsconfigOption(tsconfigPath, 'outDir');

  let text = original;
  for (const field of ['files', 'include', 'exclude']) {
    const list = config[field];
    const entries = Array.isArray(list) ? list.map(String) : [];
    if (!entries.some((entry) => coversFile(entry, oldPath))) {
      continue;
    }
    const needsAllowJs =
      lacksAllowJs &&
      (field === 'files' ||
        (field === 'include' && entries.every((entry) => /\.config\.[^/]+$/.test(entry))));
    if (needsAllowJs) {
      const options = ['allowJs'];
      if (writesNextToSource) {
        // A composite project must write its declarations.
        const isComposite = readTsconfigBooleanOption(tsconfigPath, 'composite');
        options.push(isComposite ? 'emitDeclarationOnly' : 'noEmit');
      }
      for (const option of options) {
        text = applyJsoncEdit(text, ['compilerOptions', option], true, { formattingOptions });
      }
    }
    let isCovered = false;
    for (const [index, entry] of entries.entries()) {
      if (path.posix.normalize(entry) === oldPath) {
        const renamed = entry.slice(0, -path.basename(from).length) + path.basename(to);
        text = applyJsoncEdit(text, [field, index], renamed, { formattingOptions });
        isCovered = true;
      } else {
        isCovered ||= coversFile(entry, newPath);
      }
    }
    // Without `allowJs`, a JavaScript file in `include` has no effect.
    if (!isCovered && (field !== 'include' || !lacksAllowJs || needsAllowJs)) {
      text = applyJsoncEdit(text, [field, -1], newPath, {
        formattingOptions,
        isArrayInsertion: true,
      });
    }
  }
  if (text !== original) {
    fs.writeFileSync(tsconfigPath, text);
  }
}

export function hasBaseUrlInTsconfig(projectPath: string): boolean {
  return findTsconfigFiles(projectPath).some((filePath) => hasBaseUrlInTsconfigFile(filePath));
}

export function findTsconfigFilesWithBaseUrl(projectPath: string): Array<string> {
  return findTsconfigFiles(projectPath).filter((filePath) => hasBaseUrlInTsconfigFile(filePath));
}

export async function confirmBaseUrlFix(interactive: boolean): Promise<boolean> {
  if (!interactive) {
    return true;
  }

  const command = [
    BASEURL_TSCONFIG_FIX_PACKAGE,
    ...createBaseUrlTsconfigFixArgs('<tsconfig path>'),
  ].join(' ');
  return await confirm({
    message:
      'Your tsconfig contains `baseUrl`, which prevents enabling type-aware linting.\n  ' +
      styleText(
        'gray',
        '`baseUrl` is deprecated in TypeScript 6.0 and removed in TypeScript 7.0.',
      ) +
      `\n  Download and run the external \`${BASEURL_TSCONFIG_FIX_PACKAGE}\` fixer now?\n  ` +
      styleText('gray', `Equivalent command: \`vp dlx ${command}\``),
    initialValue: true,
  });
}

export async function fixBaseUrlInTsconfig(
  projectPath: string,
  options?: {
    interactive?: boolean;
    confirmed?: boolean;
    silent?: boolean;
    onStatus?: (status: BaseUrlFixStatus, projectPath: string) => void;
  },
): Promise<BaseUrlFixStatus> {
  const files = findTsconfigFilesWithBaseUrl(projectPath);
  if (files.length === 0) {
    return 'not-needed';
  }

  const confirmed = options?.confirmed ?? (await confirmBaseUrlFix(options?.interactive ?? false));
  if (!confirmed) {
    options?.onStatus?.('declined', projectPath);
    return 'declined';
  }

  try {
    for (const filePath of files) {
      const target = path.relative(projectPath, filePath) || filePath;
      const fixArgs = createBaseUrlTsconfigFixArgs(target);
      if (!options?.silent) {
        log.info(`Running vp dlx ${BASEURL_TSCONFIG_FIX_PACKAGE} ${fixArgs.join(' ')}`);
      }
      const configs = readFixerConfigs(projectPath, files);
      const result = await runCommandSilently({
        ...getVpCommand(['dlx', BASEURL_TSCONFIG_FIX_PACKAGE, ...fixArgs]),
        cwd: projectPath,
        envs: process.env,
      });
      repairFixerConfigs(configs);

      if (result.exitCode !== 0) {
        if (!options?.silent) {
          const output = `${result.stdout.toString()}${result.stderr.toString()}`.trim();
          if (output) {
            log.warn(output);
          }
        }
        options?.onStatus?.('failed', projectPath);
        return 'failed';
      }
    }

    if (hasBaseUrlInTsconfig(projectPath)) {
      if (!options?.silent) {
        log.warn('tsconfig still contains baseUrl after running the fixer.');
      }
      options?.onStatus?.('failed', projectPath);
      return 'failed';
    }
  } catch (error) {
    if (!options?.silent && error instanceof Error) {
      log.warn(error.message);
    }
    options?.onStatus?.('failed', projectPath);
    return 'failed';
  }

  options?.onStatus?.('fixed', projectPath);
  return 'fixed';
}

/**
 * The text of the valid configs that ts5to6 can change: the ones that it finds in the package, and
 * the ones that they extend or reference.
 */
function readFixerConfigs(projectPath: string, projects: Array<string>): Map<string, string> {
  const root = findFixerRoot(projectPath);
  const files = new Set(projects);
  for (const file of fs.globSync('**/tsconfig*.json', {
    cwd: root,
    exclude: ['**/node_modules/**'],
  })) {
    files.add(path.join(root, file));
  }
  const configs = new Map<string, string>();
  for (const file of files) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      const config = parseTsconfig(text);
      if (!config) {
        continue;
      }
      configs.set(file, text);
      for (const target of referencedConfigs(config, file)) {
        files.add(target);
      }
      for (const specifier of [config.extends].flat()) {
        const base = typeof specifier === 'string' ? resolveExtends(specifier, file) : undefined;
        if (base !== undefined) {
          files.add(base);
        }
      }
    } catch {
      // ts5to6 reports a file that it needs and cannot read.
    }
  }
  return configs;
}

/** ts5to6 1.1.1 can leave `,,` or `{,` when it removes `baseUrl`. */
function repairFixerConfigs(configs: Map<string, string>): void {
  for (const [file, original] of configs) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      const cleaned = parseTsconfig(text) ? text : removeExtraCommas(text, original);
      if (cleaned !== text) {
        fs.writeFileSync(file, cleaned);
      }
    } catch {
      // The user can delete a config while ts5to6 runs.
    }
  }
}

function removeExtraCommas(text: string, original: string): string {
  let previous = '';
  let hasNewComment = false;
  const tokens = /"(?:[^"\\]|\\.)*"|\/\/.*|\/\*[^]*?\*\/|\S/g;
  const cleaned = text.replaceAll(tokens, (token) => {
    if (/^\/[/*]/.test(token)) {
      hasNewComment ||= !original.includes(token);
      return token;
    }
    const isExtra = token === ',' && (previous === ',' || previous === '{');
    previous = token;
    return isExtra ? '' : token;
  });
  // ts5to6 can also write an option into a comment. An invalid config is then better than one
  // that lost the option.
  return !hasNewComment && parseTsconfig(cleaned) ? cleaned : text;
}

/** The folder in which ts5to6 looks for configs. */
function findFixerRoot(projectPath: string): string {
  let dir = path.resolve(projectPath);
  while (dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  return projectPath;
}

export function removeDeprecatedTsconfigFalseOption(filePath: string, optionName: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }

  const options = parseCompilerOptions(text);
  if (options?.[optionName] !== false) {
    return false;
  }

  const edits = modify(text, ['compilerOptions', optionName], undefined, {});
  if (edits.length === 0) {
    return false;
  }

  const newText = applyEdits(text, edits);
  fs.writeFileSync(filePath, newText);
  return true;
}

// `vite/client` is intentionally NOT rewritten to `vite-plus/client`: per issue
// #2004 the migration preserves `vite`/`vite/*` references outside config entry
// files (a tsconfig is not a `vite.config.*`), and `vite/client` still resolves
// through the `@voidzero-dev/vite-plus-core` alias. Only `tsdown/client` is
// rewritten here (tsdown is not part of the vite scoping).
const TSCONFIG_TYPE_REPLACEMENTS = {
  'tsdown/client': 'vite-plus/pack/client',
  // Removed Vite+ exports must also migrate in type-only entry lists.
  ...Object.fromEntries(
    Object.entries(vitestV5EntryPoints).filter(([source]) => source.startsWith('vite-plus/')),
  ),
};

// A package that keeps tsdown keeps its `tsdown/client` types, like its tsdown imports.
function tsconfigTypeReplacement(type: unknown, keepTsdown: boolean): string | undefined {
  if (
    typeof type !== 'string' ||
    !hasOwnKey(TSCONFIG_TYPE_REPLACEMENTS, type) ||
    (keepTsdown && type === 'tsdown/client')
  ) {
    return undefined;
  }
  return TSCONFIG_TYPE_REPLACEMENTS[type];
}

export function hasTypesToRewriteInTsconfig(filePath: string, keepTsdown = false): boolean {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }

  const options = parseCompilerOptions(text);
  const types = options?.types;
  return (
    Array.isArray(types) && types.some((t) => tsconfigTypeReplacement(t, keepTsdown) !== undefined)
  );
}

export function hasVitestTypesInTsconfig(filePath: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }
  return listsVitestTypes(parseCompilerOptions(text)?.types);
}

function listsVitestTypes(types: JsonValue | undefined): boolean {
  return (
    Array.isArray(types) &&
    types.some((type) =>
      typeof type === 'string' ? type === 'vitest' || type.startsWith('vitest/') : false,
    )
  );
}

/**
 * The config, this one or a base, whose `types` make the project load `vitest` types. A project
 * overrides the `types` of its bases.
 */
export function findVitestTypesConfig(tsconfigPath: string): string | undefined {
  const types = readTsconfigOption(tsconfigPath, 'types');
  if (types) {
    return listsVitestTypes(types.value) ? types.file : undefined;
  }
  // A base that is not installed can hide the value, so accept it from any other base.
  const configs = new Set([tsconfigPath]);
  for (const file of configs) {
    extendedConfigs(file).forEach((base) => configs.add(base));
  }
  return Array.from(configs).find(hasVitestTypesInTsconfig);
}

export function rewriteTypesInTsconfig(filePath: string, keepTsdown = false): boolean {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }

  const options = parseCompilerOptions(text);
  const types = options?.types;
  if (!Array.isArray(types)) {
    return false;
  }

  const toReplace = types
    .map((t, i) => {
      const newVal = tsconfigTypeReplacement(t, keepTsdown);
      return newVal === undefined ? null : { i, newVal };
    })
    .filter((x): x is { i: number; newVal: string } => x !== null);

  if (toReplace.length === 0) {
    return false;
  }

  // Apply edits right-to-left so earlier element offsets stay valid after each replacement.
  let currentText = text;
  for (let j = toReplace.length - 1; j >= 0; j--) {
    const { i, newVal } = toReplace[j];
    const edits = modify(currentText, ['compilerOptions', 'types', i], newVal, {});
    if (edits.length > 0) {
      currentText = applyEdits(currentText, edits);
    }
  }

  fs.writeFileSync(filePath, currentText);
  return true;
}

/**
 * Whether a tsconfig `include` pattern can match hidden files or directories.
 * TypeScript's `*` and `**` wildcards skip path segments that start with `.`,
 * so a pattern only reaches them when one of its segments names a hidden entry
 * explicitly (`.react-router/types/**\/*`, `**\/.server/**\/*`, `**\/.*`).
 * `.` and `..` are the current and parent directory, not hidden entries.
 */
export function includePatternCoversDotFiles(pattern: string): boolean {
  return pattern
    .split(/[\\/]/)
    .some((segment) => segment.startsWith('.') && segment !== '.' && segment !== '..');
}

const DEFAULT_INCLUDE_PATTERN = '**/*';

function keepEntry(entry: JsonValue): boolean {
  return (
    typeof entry === 'string' &&
    (entry === DEFAULT_INCLUDE_PATTERN || includePatternCoversDotFiles(entry))
  );
}

/**
 * Widens the `include` list of a project's `tsconfig.json` to TypeScript's
 * default `**\/*`, so it covers `vite.config.ts`, tests and scripts as well as
 * `src`. Otherwise type-aware linting and editors check those files in an
 * inferred program with default compiler options.
 *
 * Without patterns for hidden paths, `include` is removed so the default
 * applies. Patterns for hidden paths, such as React Router's
 * `.react-router/types/**\/*`, are kept next to `**\/*` because the default
 * skips hidden directories.
 *
 * A tsconfig with `files` or project references keeps its layout. Returns
 * whether the file changed.
 */
export function widenTsconfigInclude(projectPath: string): boolean {
  const tsconfigPath = path.join(projectPath, 'tsconfig.json');
  let text: string;
  try {
    text = fs.readFileSync(tsconfigPath, 'utf8');
  } catch {
    return false;
  }
  const config: unknown = parseJsonc(text);
  if (
    !isJsonObject(config) ||
    !Array.isArray(config.include) ||
    config.files !== undefined ||
    (Array.isArray(config.references) && config.references.length > 0)
  ) {
    return false;
  }

  const include = config.include;

  let newText: string;
  if (!include.some((entry) => typeof entry === 'string' && includePatternCoversDotFiles(entry))) {
    newText = applyEdits(text, modify(text, ['include'], undefined, {}));
  } else {
    // Remove entries right-to-left so earlier element offsets stay valid, and
    // edit in place so comments inside the list survive.
    const formattingOptions = {
      insertSpaces: true,
      tabSize: 2,
      eol: text.includes('\r\n') ? '\r\n' : '\n',
    };
    newText = text;
    for (let i = include.length - 1; i >= 0; i--) {
      if (!keepEntry(include[i])) {
        newText = applyEdits(
          newText,
          modify(newText, ['include', i], undefined, { formattingOptions }),
        );
      }
    }
    if (!include.includes(DEFAULT_INCLUDE_PATTERN)) {
      newText = applyEdits(
        newText,
        modify(newText, ['include', 0], DEFAULT_INCLUDE_PATTERN, {
          formattingOptions,
          isArrayInsertion: true,
        }),
      );
    }
  }

  if (newText === text) {
    return false;
  }
  fs.writeFileSync(tsconfigPath, newText);
  return true;
}

/** Returns the nearest `tsconfig.json` in `dir` or one of its parents. */
export function findNearestTsconfig(dir: string): string | undefined {
  let current = path.resolve(dir);
  while (true) {
    const file = path.join(current, 'tsconfig.json');
    if (fs.existsSync(file)) {
      return file;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

/**
 * Reads the effective value of a boolean `compilerOptions` entry, including
 * `extends`. Returns `undefined` when a file in the chain cannot be read or
 * resolved, or when the chain has a cycle.
 */
export function readTsconfigBooleanOption(
  tsconfigPath: string,
  option: string,
): boolean | undefined {
  const result = readOption(tsconfigPath, option, compilerOptionsOf, new Set());
  return result === UNREADABLE ? undefined : result?.value === true;
}

/**
 * Finds the effective value of a `compilerOptions` entry and the file that sets
 * it. Returns `undefined` when no readable file in the `extends` chain sets it.
 */
export function readTsconfigOption(
  tsconfigPath: string,
  option: string,
  optionsOf: OptionsReader = compilerOptionsOf,
): OptionSource | undefined {
  const result = readOption(tsconfigPath, option, optionsOf, new Set());
  return result === UNREADABLE ? undefined : result;
}

type OptionsReader = (tsconfig: JsonObject) => JsonValue | undefined;

function compilerOptionsOf(tsconfig: JsonObject): JsonValue | undefined {
  return tsconfig.compilerOptions;
}

/** ts-node overrides `compilerOptions` with its own section. */
export function tsNodeOptionsOf(tsconfig: JsonObject): JsonValue | undefined {
  const tsNode = tsconfig['ts-node'];
  return isObjectValue(tsNode) ? tsNode.compilerOptions : undefined;
}

const UNREADABLE = Symbol('unreadable');

interface OptionSource {
  value: JsonValue;
  file: string;
}

type OptionValue = OptionSource | undefined | typeof UNREADABLE;

/** `ancestors` holds the files on the current `extends` path, so a shared base is not a cycle. */
function readOption(
  file: string,
  option: string,
  optionsOf: OptionsReader,
  ancestors: Set<string>,
): OptionValue {
  if (ancestors.has(file)) {
    return UNREADABLE;
  }
  ancestors.add(file);
  const value = readOwnOrInheritedOption(file, option, optionsOf, ancestors);
  ancestors.delete(file);
  return value;
}

function readTsconfig(file: string): JsonObject | undefined {
  try {
    return parseTsconfig(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function parseTsconfig(text: string): JsonObject | undefined {
  const errors: Array<ParseError> = [];
  const json = text.replace(/^\uFEFF/, '');
  const tsconfig: unknown = parseJsonc(json, errors, { allowTrailingComma: true });
  return errors.length === 0 && isJsonObject(tsconfig) ? tsconfig : undefined;
}

function readOwnOrInheritedOption(
  file: string,
  option: string,
  optionsOf: OptionsReader,
  ancestors: Set<string>,
): OptionValue {
  const tsconfig = readTsconfig(file);
  if (!tsconfig) {
    return UNREADABLE;
  }

  const options = optionsOf(tsconfig);
  if (isObjectValue(options)) {
    const value = options[option];
    // `null` resets an inherited value to the default.
    if (value !== undefined) {
      return { value, file };
    }
  }

  const extendsValue = tsconfig.extends;
  const parents: Array<JsonValue> =
    typeof extendsValue === 'string'
      ? [extendsValue]
      : Array.isArray(extendsValue)
        ? extendsValue
        : [];
  // Later entries in an `extends` array override earlier ones.
  for (const specifier of parents.toReversed()) {
    const parent = typeof specifier === 'string' ? resolveExtends(specifier, file) : undefined;
    if (parent === undefined) {
      return UNREADABLE;
    }
    const value = readOption(parent, option, optionsOf, ancestors);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function isLocalExtends(specifier: string): boolean {
  return path.isAbsolute(specifier) || /^\.{1,2}(?:[/\\]|$)/.test(specifier);
}

function resolveExtends(specifier: string, fromFile: string): string | undefined {
  const dir = path.dirname(fromFile);
  if (isLocalExtends(specifier)) {
    const file = path.resolve(dir, specifier.replaceAll('\\', '/'));
    // Only `.` and `..` can name a folder.
    const isFolder = specifier === '.' || specifier === '..';
    const candidates = isFolder ? [path.join(file, 'tsconfig.json')] : [file, `${file}.json`];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
    return undefined;
  }
  const require = createRequire(fromFile);
  for (const candidate of [specifier, `${specifier}.json`, `${specifier}/tsconfig.json`]) {
    try {
      return require.resolve(candidate);
    } catch {
      // Try the next form. TypeScript resolves these forms for package `extends`.
    }
  }
  return undefined;
}
