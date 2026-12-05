import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { styleText } from 'node:util';

import type {
  ArrayExpression,
  CallExpression,
  ImportDeclaration,
  Node,
  Span,
} from '@oxc-project/types';
import {
  confirm as promptConfirm,
  isCancel,
  log as promptLog,
} from '@voidzero-dev/vite-plus-prompts';

import { hasConfigKey, mergeJsonConfig } from '../../../binding/index.js';
import { supportedVarlockRange } from '../../dotenv/varlock.ts';
import type { WorkspacePackage } from '../../types/index.ts';
import { VITE_CONFIG_FILES } from '../../utils/constants.ts';
import { editJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { cancelAndExit } from '../../utils/prompts.ts';
import { isString, parseSource, propertyName } from '../ast-utils.ts';
import { getWorkspaceProjectPaths, sourceTreeMatches } from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import { addMigrationWarning } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import { readPackageJsonIfExists } from './shared.ts';

const VITE_INTEGRATION = '@varlock/vite-integration';
const VITE_PLUGIN_EXPORT = 'varlockVitePlugin';
const VARLOCK = 'varlock';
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
}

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

/** The project directories with a varlock Vite setup: the integration in package.json or vite.config. */
function varlockProjectDirs(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
): Array<string> {
  return getWorkspaceProjectPaths({
    rootDir,
    packages: packages ? [...packages] : undefined,
  }).filter(
    (dir) =>
      installedPackages(readPackageJsonIfExists(path.join(dir, 'package.json'))).has(
        VITE_INTEGRATION,
      ) || viteConfigFiles(dir).some(importsViteIntegration),
  );
}

/**
 * Whether a project registers varlock's Vite integration itself. Vite+
 * bundles the integration and adds it for `.env.schema`.
 */
export function detectVarlockProject(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
): boolean {
  return varlockProjectDirs(rootDir, packages).length > 0;
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'type' in value && 'start' in value;
}

function walk(node: Node, enter: (node: Node, parent: Node | undefined) => void, parent?: Node) {
  enter(node, parent);
  for (const value of Object.values(node)) {
    const children: Array<unknown> = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (isNode(child)) {
        walk(child, enter, node);
      }
    }
  }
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
  /** Calls that stay, because they pass options or are not plugin array items. */
  kept: number;
  /**
   * The text of the options object of a removed call, such as
   * `{ ssrInjectMode: 'resolved-env' }`, which becomes `dotenv` in the config.
   */
  dotenvOptions?: string;
}

/**
 * The options of a `varlockVitePlugin(...)` call that `dotenv` in the Vite+
 * config can take over: none, or only `ssrInjectMode` as a string. Returns the
 * text of the options object, `''` for a call without options, or `undefined`
 * for options that only the call can pass.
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
    ? source.slice(options.start, options.end)
    : undefined;
}

/**
 * Remove `varlockVitePlugin()` calls without arguments from plugin arrays in a
 * Vite config, and their import when nothing else uses it. Vite+ adds the
 * integration for `.env.schema` itself, and two integrations would both load
 * the schema and transform `ENV`.
 *
 * With `moveOptions`, a call whose only option is `ssrInjectMode` goes too,
 * and the result returns its options for `dotenv` in the config.
 */
export function removeVarlockVitePlugin(
  file: string,
  source: string,
  { moveOptions = false }: { moveOptions?: boolean } = {},
): VarlockPluginRemoval {
  const { program, bindings, comments } = parseSource(file, source);
  const edits: Array<Edit> = [];
  let removed = 0;
  let kept = 0;
  let dotenvOptions: string | undefined;
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || statement.source.value !== VITE_INTEGRATION) {
      continue;
    }
    const declaration: ImportDeclaration = statement;
    declaration.specifiers.forEach((specifier, index) => {
      if (
        specifier.type !== 'ImportSpecifier' ||
        specifier.imported.type !== 'Identifier' ||
        specifier.imported.name !== VITE_PLUGIN_EXPORT
      ) {
        return;
      }
      const references = new Set(
        bindings.find((binding) => binding.start === specifier.local.start)?.references ?? [],
      );
      const removedCalls = new Set<number>();
      const parents = new Map<Node, Node>();
      const removable = new Map<ArrayExpression, Set<Node>>();
      walk(program, (node, parent) => {
        if (parent) {
          parents.set(node, parent);
        }
        if (
          node.type !== 'CallExpression' ||
          node.callee.type !== 'Identifier' ||
          !references.has(node.callee.start)
        ) {
          return;
        }
        if (parent?.type !== 'ArrayExpression') {
          kept++;
          return;
        }
        const options = movableOptions(source, node);
        // Calls with different options cannot share one `dotenv` config.
        const movable =
          options === '' ||
          (options !== undefined &&
            moveOptions &&
            (dotenvOptions === undefined || dotenvOptions === options));
        if (!movable) {
          kept++;
          return;
        }
        if (options) {
          dotenvOptions = options;
        }
        removable.set(parent, (removable.get(parent) ?? new Set()).add(node));
        removedCalls.add(node.callee.start);
        removed++;
      });
      for (const [array, calls] of removable) {
        edits.push(...pluginRemovals(source, array, calls, parents, comments));
      }
      if ([...references].some((reference) => !removedCalls.has(reference))) {
        return;
      }
      if (declaration.specifiers.length === 1) {
        edits.push(wholeStatement(source, declaration));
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
    });
  }
  let rewritten = source;
  for (const edit of edits.toSorted((left, right) => right.start - left.start)) {
    rewritten = rewritten.slice(0, edit.start) + rewritten.slice(edit.end);
  }
  return dotenvOptions === undefined
    ? { source: rewritten, removed, kept }
    : { source: rewritten, removed, kept, dotenvOptions };
}

function hasDotenvConfig(file: string): boolean {
  try {
    return hasConfigKey(file, 'dotenv');
  } catch {
    // Without a config object to inspect, the options cannot move.
    return true;
  }
}

/**
 * `source`, the content of the Vite config `file`, with `dotenv: <options>`
 * added to the config object, or `undefined` when the config object cannot
 * take it.
 */
function withDotenvConfig(file: string, source: string, options: string): string | undefined {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-migrate-dotenv-'));
  try {
    const config = path.join(dir, path.basename(file));
    const value = path.join(dir, 'dotenv.txt');
    fs.writeFileSync(config, source);
    fs.writeFileSync(value, options);
    // `mergeJsonConfig` inserts the text of `value` as the value of the key.
    const result = mergeJsonConfig(config, value, 'dotenv');
    return result.updated ? result.content : undefined;
  } catch {
    return undefined;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Remove the varlock Vite plugin from the config `file`, and move the options
 * of a removed call to `dotenv`. The call stays when they cannot move.
 */
function migrateViteConfig(file: string, source: string): VarlockPluginRemoval {
  const result = removeVarlockVitePlugin(file, source, { moveOptions: !hasDotenvConfig(file) });
  if (result.dotenvOptions === undefined) {
    return result;
  }
  const migrated = withDotenvConfig(file, result.source, result.dotenvOptions);
  return migrated === undefined
    ? removeVarlockVitePlugin(file, source)
    : { ...result, source: migrated };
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
 *   `ssrInjectMode` option to `dotenv` when it has no other options.
 * - Remove `@varlock/vite-integration` when nothing else imports it.
 * - Keep `varlock`, which the project needs for the CLI, `varlock/env`, and
 *   the types, and add it when the project only had it through the
 *   integration.
 *
 * `.env.schema` stays unchanged, so the project loads the same values.
 */
export function migrateVarlockToVitePlus(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
  report?: MigrationReport,
) {
  let changed = false;
  let dependencyChanged = false;
  for (const dir of varlockProjectDirs(rootDir, packages)) {
    const isRoot = dir === rootDir;
    for (const file of viteConfigFiles(dir)) {
      const source = fs.readFileSync(file, 'utf8');
      const result = migrateViteConfig(file, source);
      if (result.source !== source) {
        fs.writeFileSync(file, result.source);
        changed = true;
      }
      if (result.kept > 0) {
        addMigrationWarning(
          report,
          `Kept ${VITE_PLUGIN_EXPORT}(...) in ${displayRelative(file)}: Vite+ adds the varlock integration itself, so both would run. Move \`ssrInjectMode\` to \`dotenv: { ssrInjectMode }\` and remove the call, or set \`dotenv: { schema: false }\` to keep only yours.`,
        );
      }
    }

    const packageJsonPath = path.join(dir, 'package.json');
    const installed = installedPackages(readPackageJsonIfExists(packageJsonPath));
    if (installed.has(VITE_INTEGRATION)) {
      const use = findUse(dir, isRoot, (content) => VITE_INTEGRATION_REFERENCE.test(content));
      if (use === undefined) {
        dependencyChanged =
          removeDependency(packageJsonPath, VITE_INTEGRATION) || dependencyChanged;
        dependencyChanged = addVarlockDependency(packageJsonPath) || dependencyChanged;
      } else {
        addMigrationWarning(
          report,
          `Kept the ${VITE_INTEGRATION} dependency in ${displayRelative(packageJsonPath)}: ${use} still uses it.`,
        );
      }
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
