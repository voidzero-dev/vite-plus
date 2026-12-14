import fs from 'node:fs';
import path from 'node:path';
import { styleText } from 'node:util';

import type {
  ArrayExpression,
  CallExpression,
  ImportDeclaration,
  ImportSpecifier,
  Node,
  Program,
  Span,
} from '@oxc-project/types';
import {
  confirm as promptConfirm,
  isCancel,
  log as promptLog,
} from '@voidzero-dev/vite-plus-prompts';

import { addConfigProperty, parseConfig, propertyValues, walk } from '../../dotenv/config-edit.ts';
import type { AddWorkspace } from '../../dotenv/varlock.ts';
import {
  addVarlockCommand,
  supportedVarlockRange,
  varlockRangeWarning,
} from '../../dotenv/varlock.ts';
import type { WorkspacePackage } from '../../types/index.ts';
import { VITE_CONFIG_FILES } from '../../utils/constants.ts';
import { editJsonFile, readJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { cancelAndExit } from '../../utils/prompts.ts';
import { isString, parseSource, propertyName } from '../ast-utils.ts';
import { getWorkspaceProjectPaths, sourceTreeMatches } from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import { addMigrationWarning } from '../report.ts';
import { configEnvUse } from '../varlock/env-reads.ts';
import type { VitePlusIntegration } from '../varlock/integration-state.ts';
import { vitePlusIntegration } from '../varlock/integration-state.ts';
import type { DependencyBag } from './shared.ts';
import { findDeclaredSpec, readPackageJsonIfExists } from './shared.ts';

const VITE_INTEGRATION = '@varlock/vite-integration';
const VITE_PLUGIN_EXPORT = 'varlockVitePlugin';
const VARLOCK = 'varlock';
const VARLOCK_ENV = 'varlock/env';
const VARLOCK_AUTO_LOAD = 'varlock/auto-load';
/** The dependency fields from which the migration removes a package; a peer stays a contract. */
const INSTALL_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;

const VITE_INTEGRATION_REFERENCE = /['"`]@varlock\/vite-integration(?:\/[^'"`]*)?['"`]/;
// Framework components import modules in their script blocks.
const CODE_EXTENSIONS = new Set([
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.vue',
  '.svelte',
  '.astro',
]);

interface Edit {
  start: number;
  end: number;
  /** The text that replaces the span; none removes it. */
  text?: string;
}

/** The parts of package.json that decide which imports `vp migrate` rewrites. */
type PackageManifest = DependencyBag & { name?: string };

function installedPackages(pkg: DependencyBag | undefined): Set<string> {
  const names = new Set<string>();
  for (const field of INSTALL_FIELDS) {
    for (const name of Object.keys(pkg?.[field] ?? {})) {
      names.add(name);
    }
  }
  return names;
}

function viteConfigFiles(dir: string): Array<string> {
  return VITE_CONFIG_FILES.map((file) => path.join(dir, file)).filter((file) =>
    fs.existsSync(file),
  );
}

function importsViteIntegration(file: string): boolean {
  try {
    return VITE_INTEGRATION_REFERENCE.test(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
}

/**
 * The configs in `dir` that import the integration and set `dotenv.schema`
 * to `false`: the project keeps its own integration there.
 */
function ownIntegrationConfigs(dir: string): Array<string> {
  return viteConfigFiles(dir).filter((file) => {
    if (!importsViteIntegration(file)) {
      return false;
    }
    try {
      return vitePlusIntegration(file, fs.readFileSync(file, 'utf8'), dir).state === 'off';
    } catch {
      return false;
    }
  });
}

interface VarlockProjects {
  /** The project directories with a varlock Vite setup to migrate. */
  dirs: Array<string>;
  /** The configs that keep their own integration, as `displayRelative` names them. */
  ownConfigs: Set<string>;
}

/**
 * The project directories with a varlock Vite setup: the integration in
 * package.json or vite.config. A directory whose configs all keep their own
 * integration is not one: the project chose that setup with
 * `dotenv: { schema: false }`, so the migration has nothing to change there.
 */
function varlockProjects(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
): VarlockProjects {
  const projects = getWorkspaceProjectPaths({
    rootDir,
    packages: packages ? [...packages] : undefined,
  }).map((dir) => {
    const configs = viteConfigFiles(dir).filter(importsViteIntegration);
    return {
      dir,
      configs,
      own: ownIntegrationConfigs(dir),
      installed: installedPackages(readPackageJsonIfExists(path.join(dir, 'package.json'))).has(
        VITE_INTEGRATION,
      ),
    };
  });
  const ownConfigs = new Set(
    projects.flatMap(({ own }) => own.map((file) => displayRelative(file))),
  );
  const dirs = projects
    .filter(({ dir, configs, own, installed }) => {
      if (configs.length > own.length) {
        return true;
      }
      // Without a config of its own, the root dependency can serve the
      // integration that a package keeps.
      const servesOwnConfig = configs.length > 0 || (dir === rootDir && ownConfigs.size > 0);
      return installed && !servesOwnConfig;
    })
    .map(({ dir }) => dir);
  return { dirs, ownConfigs };
}

/**
 * Whether a project registers varlock's Vite integration itself. Vite+
 * bundles the integration and adds it for `.env.schema`.
 */
export function detectVarlockProject(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
): boolean {
  return varlockProjects(rootDir, packages).dirs.length > 0;
}

/**
 * The span that removes `item`, at `index` in `items`, from a comma-separated
 * list, with one comma next to it. `open` and `close` are the positions just
 * inside the brackets. A list item alone on its line takes the whole line
 * with it.
 */
function listItemRemoval(
  source: string,
  item: Span,
  items: ReadonlyArray<Span | null>,
  index: number,
  bounds: { open: number; close: number },
  comments: ReadonlyArray<Span>,
): Edit {
  const { open, close } = bounds;
  const commaBetween = (from: number, to: number) => {
    for (let at = from; at < to; at++) {
      const comment = comments.find((span) => span.start <= at && at < span.end);
      if (comment) {
        at = comment.end - 1;
      } else if (source[at] === ',') {
        return at;
      }
    }
    return undefined;
  };
  const following = commaBetween(item.end, items[index + 1]?.start ?? close);
  const preceding =
    following === undefined ? commaBetween(items[index - 1]?.end ?? open, item.start) : undefined;
  let start = preceding ?? item.start;
  let end = following === undefined ? item.end : following + 1;
  if (following !== undefined) {
    while (source[end] === ' ' || source[end] === '\t') {
      end++;
    }
  }
  const lineStart = source.lastIndexOf('\n', start - 1) + 1;
  const newline = source.indexOf('\n', end);
  const lineEnd = newline === -1 ? source.length : newline;
  if (source.slice(lineStart, start).trim() === '' && source.slice(end, lineEnd).trim() === '') {
    start = lineStart;
    end = newline === -1 ? lineEnd : newline + 1;
  }
  return { start, end };
}

function wholeStatement(source: string, node: Span): Edit {
  const newline = source.indexOf('\n', node.end);
  const lineStart = source.lastIndexOf('\n', node.start - 1) + 1;
  const end = newline === -1 ? source.length : newline + 1;
  return source.slice(lineStart, node.start).trim() === '' &&
    source.slice(node.end, end).trim() === ''
    ? { start: lineStart, end }
    : { start: node.start, end: node.end };
}

/**
 * The edits that remove `calls` from `array`. When no plugin is left, the
 * `plugins` property goes too, so that the config does not keep an empty list.
 */
function pluginRemovals(
  source: string,
  array: ArrayExpression,
  calls: ReadonlySet<Node>,
  parents: ReadonlyMap<Node, Node>,
  comments: ReadonlyArray<Span>,
): Array<Edit> {
  const property = parents.get(array);
  const object = property ? parents.get(property) : undefined;
  if (
    array.elements.every((element) => element === null || calls.has(element)) &&
    property?.type === 'Property' &&
    propertyName(property.key) === 'plugins' &&
    object?.type === 'ObjectExpression'
  ) {
    if (object.properties.length === 1) {
      return [{ start: object.start + 1, end: object.end - 1 }];
    }
    return [
      listItemRemoval(
        source,
        property,
        object.properties,
        object.properties.findIndex((other) => other.start === property.start),
        { open: object.start + 1, close: object.end - 1 },
        comments,
      ),
    ];
  }
  return Array.from(calls, (call) =>
    listItemRemoval(
      source,
      call,
      array.elements,
      array.elements.findIndex((element) => element?.start === call.start),
      { open: array.start + 1, close: array.end - 1 },
      comments,
    ),
  );
}

export interface VarlockPluginRemoval {
  /** The rewritten source, or the original when nothing changed. */
  source: string;
  removed: number;
  /**
   * Calls that stay: all of them, when one cannot go. At least 1 when the
   * plugin stays imported for another use.
   */
  kept: number;
  /** The calls stay because the default export is not a Vite+ `defineConfig(...)`. */
  withoutVitePlusConfig?: boolean;
  /**
   * The calls stay because Vite+ does not add its integration to the config,
   * or the migration cannot tell: a state other than `loads`.
   */
  integration?: VitePlusIntegration;
  /**
   * The text of the options object of a removed call, such as
   * `{ ssrInjectMode: 'resolved-env' }`, which becomes `dotenv` in the config.
   */
  dotenvOptions?: string;
  /** `import 'varlock/auto-load'` took the place of the import of the integration. */
  autoLoadAdded?: boolean;
  /**
   * Why the config got `varlock/auto-load` although the migration found no
   * read of a loaded variable in it: it could not tell.
   */
  autoLoadReason?: string;
}

/**
 * The options of a `varlockVitePlugin(...)` call that `dotenv` in the Vite+
 * config can take over: none, or only `ssrInjectMode` as a string. Returns the
 * options object as one line of text, `''` for a call without options, or
 * `undefined` for options that only the call can pass.
 */
function movableOptions(source: string, call: CallExpression): string | undefined {
  const [options] = call.arguments;
  if (options === undefined) {
    return '';
  }
  if (call.arguments.length > 1 || options.type !== 'ObjectExpression') {
    return undefined;
  }
  if (options.properties.length === 0) {
    return '';
  }
  const [property] = options.properties;
  return options.properties.length === 1 &&
    property.type === 'Property' &&
    !property.computed &&
    propertyName(property.key) === 'ssrInjectMode' &&
    isString(property.value)
    ? `{ ssrInjectMode: ${source.slice(property.value.start, property.value.end)} }`
    : undefined;
}

/**
 * The imports of `module` in `program`, without type-only imports, which do
 * not run the module.
 */
function valueImports(program: Program, module: string): Array<ImportDeclaration> {
  return program.body.filter(
    (statement): statement is ImportDeclaration =>
      statement.type === 'ImportDeclaration' &&
      statement.importKind !== 'type' &&
      statement.source.value === module,
  );
}

/**
 * Remove the `varlockVitePlugin(...)` calls from the plugin list of a Vite
 * config, and their import when nothing else uses it. Vite+ adds the
 * integration for `.env.schema` itself, and two integrations would both load
 * the schema and transform `ENV`.
 *
 * The calls go only all together: when each one is an item of the `plugins`
 * list of the one config object, and all pass the same options. A call
 * under a condition, or one whose options differ from another, would make
 * the options of one branch apply to all, so the calls stay. Options go with
 * `moveOptions`, which returns them for `dotenv` in the config, and only
 * when `ssrInjectMode` is the only one.
 *
 * When the import goes, and the config reads `varlock/env` or `loadEarly` is
 * set, it gets `import 'varlock/auto-load'` in its place: the import of the
 * integration loaded the schema before the config ran, and the integration
 * that Vite+ adds loads it later.
 */
export function removeVarlockVitePlugin(
  file: string,
  source: string,
  { moveOptions = false, loadEarly = false }: { moveOptions?: boolean; loadEarly?: boolean } = {},
): VarlockPluginRemoval {
  const { program, bindings, comments } = parseSource(file, source);
  // With more than one config object, such as the returns of two branches,
  // a call may apply only to some of them.
  const { objects } = parseConfig(file, source);
  const pluginLists = new Set(
    objects.length === 1 ? propertyValues(objects, 'plugins').map((value) => value.start) : [],
  );
  const specifiers: Array<{
    declaration: ImportDeclaration;
    specifier: ImportSpecifier;
    index: number;
    references: Set<number>;
  }> = [];
  for (const declaration of valueImports(program, VITE_INTEGRATION)) {
    declaration.specifiers.forEach((specifier, index) => {
      if (
        specifier.type === 'ImportSpecifier' &&
        specifier.imported.type === 'Identifier' &&
        specifier.imported.name === VITE_PLUGIN_EXPORT
      ) {
        const binding = bindings.find((other) => other.start === specifier.local.start);
        specifiers.push({
          declaration,
          specifier,
          index,
          references: new Set(binding?.references ?? []),
        });
      }
    });
  }
  const references = new Set(specifiers.flatMap((entry) => [...entry.references]));
  const parents = new Map<Node, Node>();
  const calls: Array<{ call: CallExpression; list: ArrayExpression | undefined }> = [];
  walk(program, (node, parent) => {
    if (parent) {
      parents.set(node, parent);
    }
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'Identifier' &&
      references.has(node.callee.start)
    ) {
      calls.push({
        call: node,
        list:
          parent?.type === 'ArrayExpression' && pluginLists.has(parent.start) ? parent : undefined,
      });
    }
  });
  const options = new Set(calls.map(({ call }) => movableOptions(source, call)));
  const [dotenvOptions] = options;
  const movable =
    calls.length === references.size &&
    calls.every(({ list }) => list !== undefined) &&
    !options.has(undefined) &&
    options.size <= 1 &&
    (dotenvOptions === undefined || dotenvOptions === '' || moveOptions);
  if (!movable) {
    return { source, removed: 0, kept: Math.max(calls.length, 1) };
  }

  const edits: Array<Edit> = [];
  const removable = new Map<ArrayExpression, Set<Node>>();
  for (const { call, list } of calls) {
    if (list !== undefined) {
      removable.set(list, (removable.get(list) ?? new Set()).add(call));
    }
  }
  for (const [list, listCalls] of removable) {
    edits.push(...pluginRemovals(source, list, listCalls, parents, comments));
  }
  let autoLoad =
    (loadEarly || valueImports(program, VARLOCK_ENV).length > 0) &&
    valueImports(program, VARLOCK_AUTO_LOAD).length === 0;
  let autoLoadAdded = false;
  for (const { declaration, specifier, index } of specifiers) {
    if (declaration.specifiers.length === 1) {
      const statement = wholeStatement(source, declaration);
      if (autoLoad) {
        const quote = source[declaration.source.start];
        const newline = source.slice(statement.start, statement.end).endsWith('\n') ? '\n' : '';
        edits.push({
          ...statement,
          text: `import ${quote}${VARLOCK_AUTO_LOAD}${quote};${newline}`,
        });
        autoLoad = false;
        autoLoadAdded = true;
      } else {
        edits.push(statement);
      }
    } else if (declaration.specifiers.every((other) => other.type === 'ImportSpecifier')) {
      edits.push(
        listItemRemoval(
          source,
          specifier,
          declaration.specifiers,
          index,
          {
            open: source.indexOf('{', declaration.start) + 1,
            close: source.lastIndexOf('}', declaration.source.start),
          },
          comments,
        ),
      );
    }
  }
  let rewritten = source;
  for (const edit of edits.toSorted((left, right) => right.start - left.start)) {
    rewritten = rewritten.slice(0, edit.start) + (edit.text ?? '') + rewritten.slice(edit.end);
  }
  const result: VarlockPluginRemoval = { source: rewritten, removed: calls.length, kept: 0 };
  if (dotenvOptions !== undefined && dotenvOptions !== '') {
    result.dotenvOptions = dotenvOptions;
  }
  if (autoLoadAdded) {
    result.autoLoadAdded = true;
  }
  return result;
}

/** Whether the `vp migrate` import rewrite moves imports of `module` in the package to `vite-plus`. */
function importsVitePlus(module: string, pkg: PackageManifest | undefined): boolean {
  const runtime = (name: string) =>
    pkg?.dependencies?.[name] !== undefined || pkg?.peerDependencies?.[name] !== undefined;
  switch (module) {
    case 'vite-plus':
      return true;
    case 'vite': {
      // A published Vite plugin keeps its `vite` imports.
      const name = pkg?.name?.replace(/^@[^/]+\//, '');
      return (
        !runtime('vite') && !name?.startsWith('vite-plugin-') && !name?.startsWith('unplugin-')
      );
    }
    case 'vitest/config':
      return !runtime('vitest');
    default:
      return false;
  }
}

/**
 * Whether the Vite+ `defineConfig` makes the default export of the config
 * `file`, after `vp migrate` rewrites its imports. Vite+ adds the varlock
 * integration only to such a config.
 */
function exportsVitePlusConfig(
  file: string,
  source: string,
  pkg: PackageManifest | undefined,
): boolean {
  const { program } = parseSource(file, source);
  let exported: Node | undefined = program.body.find(
    (statement) => statement.type === 'ExportDefaultDeclaration',
  )?.declaration;
  while (
    exported?.type === 'ParenthesizedExpression' ||
    exported?.type === 'TSAsExpression' ||
    exported?.type === 'TSSatisfiesExpression'
  ) {
    exported = exported.expression;
  }
  if (exported?.type !== 'CallExpression' || exported.callee.type !== 'Identifier') {
    return false;
  }
  const { name } = exported.callee;
  return program.body.some(
    (statement) =>
      statement.type === 'ImportDeclaration' &&
      statement.importKind !== 'type' &&
      importsVitePlus(statement.source.value, pkg) &&
      statement.specifiers.some(
        (specifier) =>
          specifier.type === 'ImportSpecifier' &&
          specifier.importKind !== 'type' &&
          specifier.imported.type === 'Identifier' &&
          specifier.imported.name === 'defineConfig' &&
          specifier.local.name === name,
      ),
  );
}

/**
 * Remove the varlock Vite plugin from the config `file` of the project in
 * `dir`, and move the options of the removed calls to `dotenv`.
 *
 * The calls stay when they cannot move, and when Vite+ would not add its
 * integration to the config: the calls would go, and nothing would load the
 * schema. That is a config that does not export the Vite+ `defineConfig`,
 * that sets `dotenv.schema` to `false`, or whose root has no schema. They
 * also stay when the migration cannot read `root` or `dotenv`.
 *
 * A config that reads a variable of the env files in its root when it loads
 * gets `varlock/auto-load`, and so does one for which the migration cannot
 * tell, with a reason for a warning. See `configEnvUse`.
 */
function migrateViteConfig(
  file: string,
  source: string,
  pkg: PackageManifest | undefined,
  dir: string,
): VarlockPluginRemoval {
  const result = removeVarlockVitePlugin(file, source, { moveOptions: true });
  const calls = result.removed + result.kept;
  if (calls === 0) {
    return result;
  }
  const kept = { source, removed: 0, kept: calls };
  const integration = vitePlusIntegration(file, source, dir);
  if (integration.state === 'off') {
    return { ...kept, integration };
  }
  if (!exportsVitePlusConfig(file, source, pkg)) {
    return { ...kept, withoutVitePlusConfig: true };
  }
  if (integration.state !== 'loads') {
    return { ...kept, integration };
  }
  if (result.removed === 0) {
    return result;
  }
  const envUse = configEnvUse(file, source, integration.schemaRoot);
  const remove = (from: string, moveOptions: boolean): VarlockPluginRemoval => {
    const removal = removeVarlockVitePlugin(file, from, {
      moveOptions,
      loadEarly: envUse.reads || envUse.unknown !== undefined,
    });
    return removal.autoLoadAdded && envUse.unknown !== undefined
      ? { ...removal, autoLoadReason: envUse.unknown }
      : removal;
  };
  if (result.dotenvOptions === undefined) {
    return remove(source, true);
  }
  // `dotenv` goes in before the calls go out, so that a config whose only
  // property was `plugins` keeps its layout. A config that already sets
  // `dotenv`, or has no single config object, keeps the calls.
  const withDotenv = addConfigProperty(file, source, 'dotenv', result.dotenvOptions);
  return withDotenv === undefined ? remove(source, false) : remove(withDotenv, true);
}

/** The first file in `dir` whose content matches, as a reason to keep a dependency. */
function findUse(
  dir: string,
  isRoot: boolean,
  matches: (content: string) => boolean,
): string | undefined {
  let found: string | undefined;
  sourceTreeMatches(
    dir,
    (content, file) => {
      if (!matches(content)) {
        return false;
      }
      found = file;
      return true;
    },
    {
      // The root can serve any package, so its scan covers the whole workspace.
      crossPackageBoundaries: isRoot,
      extensions: CODE_EXTENSIONS,
    },
  );
  return found === undefined ? undefined : displayRelative(found);
}

function packageName(packageJsonPath: string): string | undefined {
  try {
    const { name } = readJsonFile(packageJsonPath);
    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

function removeDependency(packageJsonPath: string, name: string): boolean {
  let removed = false;
  editJsonFile<DependencyBag>(packageJsonPath, (json) => {
    for (const field of INSTALL_FIELDS) {
      const dependencies = json[field];
      if (dependencies?.[name] !== undefined) {
        delete dependencies[name];
        removed = true;
        if (Object.keys(dependencies).length === 0) {
          delete json[field];
        }
      }
    }
    return removed ? json : undefined;
  });
  return removed;
}

/**
 * Add `varlock` to `dependencies`. A project that got it only as a peer of
 * the integration would lose it with the integration.
 */
function addVarlockDependency(packageJsonPath: string): boolean {
  let added = false;
  editJsonFile<DependencyBag>(packageJsonPath, (json) => {
    if (installedPackages(json).has(VARLOCK)) {
      return undefined;
    }
    // Package managers keep `dependencies` sorted when they add one.
    const entries = Object.entries({ ...json.dependencies, [VARLOCK]: supportedVarlockRange() });
    json.dependencies = Object.fromEntries(entries.toSorted(([a], [b]) => (a < b ? -1 : 1)));
    added = true;
    return json;
  });
  return added;
}

/**
 * Move a varlock Vite setup to Vite+, which adds varlock's Vite integration
 * for `.env.schema` itself:
 *
 * - Remove `varlockVitePlugin()` from the Vite config, and move its
 *   `ssrInjectMode` option to `dotenv` when it has no other options
 *   (`removeVarlockVitePlugin`). The calls stay when the config does not
 *   export the Vite+ `defineConfig(...)`, which adds the integration.
 * - Remove `@varlock/vite-integration` when nothing else imports it.
 * - Keep `varlock`, which the project needs for the CLI, `varlock/env`, and
 *   the types, and add it when the project only had it through the
 *   integration.
 *
 * `.env.schema` stays unchanged, so the project loads the same values.
 * `workspace` gives the package manager, for the `vp add` command that a
 * warning names.
 */
export function migrateVarlockToVitePlus(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
  report?: MigrationReport,
  workspace?: AddWorkspace,
) {
  let changed = false;
  let dependencyChanged = false;
  const { dirs, ownConfigs } = varlockProjects(rootDir, packages);
  // Two passes: the scan for a use of the integration reads the whole
  // workspace for the root package, so every config must have its new source
  // before the first scan. In one pass, a root that declares the dependency
  // for the config of a package kept it until a second run.
  for (const dir of dirs) {
    const packageJsonPath = path.join(dir, 'package.json');
    const packageJson = readPackageJsonIfExists(packageJsonPath);
    const manifest = packageJson && { ...packageJson, name: packageName(packageJsonPath) };
    for (const file of viteConfigFiles(dir)) {
      const source = fs.readFileSync(file, 'utf8');
      const result = migrateViteConfig(file, source, manifest, dir);
      if (result.source !== source) {
        fs.writeFileSync(file, result.source);
        changed = true;
      }
      if (result.autoLoadReason !== undefined) {
        addMigrationWarning(
          report,
          `Added \`import '${VARLOCK_AUTO_LOAD}'\` to ${displayRelative(file)}: ${result.autoLoadReason}, so the migration cannot tell if the config reads values of .env.schema before Vite+ loads them. The import loads them first, as the import of ${VITE_INTEGRATION} did. Remove it if the config reads none.`,
        );
      }
      if (result.withoutVitePlusConfig) {
        addMigrationWarning(
          report,
          `Kept ${VITE_PLUGIN_EXPORT}(...) in ${displayRelative(file)}: Vite+ adds its varlock integration only to \`export default defineConfig(...)\` from \`vite-plus\`, and this config exports something else. To switch, export the config through \`defineConfig\` and remove the call.`,
        );
      } else if (result.integration?.state === 'no-schema') {
        const root = displayRelative(result.integration.root) || 'the project directory';
        addMigrationWarning(
          report,
          `Kept ${VITE_PLUGIN_EXPORT}(...) in ${displayRelative(file)}: Vite+ adds its varlock integration only when the root of the config has .env.schema or a package.json with \`varlock.loadPath\`, and ${root} has neither. The call stays the only integration. To move it to Vite+, run \`vp dotenv init\` in that directory, then \`vp migrate\` again.`,
        );
      } else if (result.integration?.state === 'unknown') {
        addMigrationWarning(
          report,
          `Kept ${VITE_PLUGIN_EXPORT}(...) in ${displayRelative(file)}: the migration cannot read \`${result.integration.option}\` of the config, so it cannot tell if Vite+ adds its varlock integration. Vite+ adds it when the root has .env.schema and \`dotenv.schema\` is not false. If it does, remove the call.`,
        );
      } else if (result.integration === undefined && result.kept > 0) {
        addMigrationWarning(
          report,
          `Kept ${VITE_PLUGIN_EXPORT}(...) in ${displayRelative(file)}: Vite+ adds the varlock integration itself, so both would run. The migration moves the calls only when each one is an item of the \`plugins\` list of the config and all pass the same options, with \`ssrInjectMode\` as the only one. Move \`ssrInjectMode\` to \`dotenv: { ssrInjectMode }\` and remove the calls, or set \`dotenv: { schema: false }\` to keep only yours.`,
        );
      }
    }
  }

  for (const dir of dirs) {
    const isRoot = dir === rootDir;
    const packageJsonPath = path.join(dir, 'package.json');
    const packageJson = readPackageJsonIfExists(packageJsonPath);
    const installed = installedPackages(packageJson);
    if (installed.has(VITE_INTEGRATION)) {
      const use = findUse(dir, isRoot, (content) => VITE_INTEGRATION_REFERENCE.test(content));
      if (use === undefined) {
        dependencyChanged =
          removeDependency(packageJsonPath, VITE_INTEGRATION) || dependencyChanged;
        dependencyChanged = addVarlockDependency(packageJsonPath) || dependencyChanged;
      } else if (!ownConfigs.has(use)) {
        // A config that keeps its own integration uses the dependency by choice.
        addMigrationWarning(
          report,
          `Kept the ${VITE_INTEGRATION} dependency in ${displayRelative(packageJsonPath)}: ${use} still uses it.`,
        );
      }
    }
    const range = packageJson === undefined ? undefined : findDeclaredSpec(packageJson, VARLOCK);
    const rangeWarning =
      range === undefined
        ? undefined
        : varlockRangeWarning(
            range,
            displayRelative(packageJsonPath),
            addVarlockCommand(dir, workspace),
          );
    if (rangeWarning !== undefined) {
      addMigrationWarning(report, rangeWarning);
    }
  }
  changed ||= dependencyChanged;
  if (report && changed) {
    report.varlockMigrated = true;
  }
  return { changed, dependencyChanged };
}

export async function confirmVarlockMigration(interactive: boolean): Promise<boolean> {
  if (interactive) {
    const confirmed = await promptConfirm({
      message:
        'Migrate the varlock setup to Vite+?\n  ' +
        styleText(
          'gray',
          'Vite+ adds the varlock Vite integration for `.env.schema` itself. `varlockVitePlugin()` leaves the Vite config and `@varlock/vite-integration` leaves the dependencies. `varlock` and `.env.schema` stay as they are.',
        ),
      initialValue: true,
    });
    if (isCancel(confirmed)) {
      cancelAndExit();
    }
    return confirmed;
  }
  promptLog.info('varlock Vite integration detected. Auto-migrating to Vite+...');
  return true;
}
