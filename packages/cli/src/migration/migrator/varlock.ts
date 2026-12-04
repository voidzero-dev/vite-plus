import fs from 'node:fs';
import path from 'node:path';
import { styleText } from 'node:util';

import type { ArrayExpression, ImportDeclaration, Node, Span } from '@oxc-project/types';
import {
  confirm as promptConfirm,
  isCancel,
  log as promptLog,
} from '@voidzero-dev/vite-plus-prompts';

import { adoptVitePlusTypeGenerator } from '../../dotenv/schema-header.ts';
import { DOTENV_SCHEMA_FILE, resolveVarlockPackage } from '../../dotenv/varlock.ts';
import type { WorkspacePackage } from '../../types/index.ts';
import { VITE_CONFIG_FILES } from '../../utils/constants.ts';
import { editJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { cancelAndExit } from '../../utils/prompts.ts';
import { parseSource, propertyName } from '../ast-utils.ts';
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

// An import, require, or resolve of `varlock` or a subpath, as in `from 'varlock/env'`.
// Not `@varlock/*` packages, whose specifier does not start with `varlock`.
const VARLOCK_MODULE_REFERENCE =
  /(?:\bfrom|\bimport|\bimport\.meta\.resolve|\brequire(?:\.resolve)?)\s*\(?\s*(?:\/\*[\s\S]*?\*\/\s*)*['"`]varlock(?:\/[^'"`]*)?['"`]/;
// The varlock CLI in command position, as in `varlock run --` or `npx varlock load`.
const VARLOCK_COMMAND =
  /(?:^|[\s;&|("'=/\\`])varlock(?:\.(?:cmd|exe|ps1))?(?=[ \t]+\S|[ \t]*$|["'`;&|)])/m;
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
// Shell scripts, CI workflows, and other text that can run the CLI.
const TEXT_FILES = /\.(?:sh|bash|zsh|ya?ml|toml)$/;
const TYPE_GENERATOR = /@generate(?:Ts|VitePlus)Types\(([^()]*)\)/;
const OTHER_PLUGIN = /@plugin\(\s*(?!vite-plus\s*\))[^)]/;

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
 * Whether a project uses varlock through its Vite integration, which Vite+
 * bundles and adds for `.env.schema` itself.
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
}

/**
 * Remove `varlockVitePlugin()` calls without arguments from plugin arrays in a
 * Vite config, and their import when nothing else uses it. Vite+ adds the
 * integration for `.env.schema` itself, and two integrations would both load
 * the schema and transform `ENV`.
 */
export function removeVarlockVitePlugin(file: string, source: string): VarlockPluginRemoval {
  const { program, bindings, comments } = parseSource(file, source);
  const edits: Array<Edit> = [];
  let removed = 0;
  let kept = 0;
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
        if (node.arguments.length > 0 || parent?.type !== 'ArrayExpression') {
          kept++;
          return;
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
  return { source: rewritten, removed, kept };
}

/** The types file that the schema generates, which a migration must not count as a use. */
function generatedTypesFile(dir: string, schema: string | undefined): string | undefined {
  const args = schema === undefined ? undefined : TYPE_GENERATOR.exec(schema)?.[1];
  if (args === undefined) {
    return undefined;
  }
  const file = /\bpath\s*=\s*(['"]?)([^,'"\s)]+)\1/.exec(args)?.[2] ?? 'env.d.ts';
  return path.resolve(dir, file);
}

/** The first file in `dir` whose content matches, as a reason to keep a dependency. */
function findUse(
  dir: string,
  isRoot: boolean,
  matches: (content: string, file: string) => boolean,
  skipFile?: string,
): string | undefined {
  let found: string | undefined;
  sourceTreeMatches(
    dir,
    (content, file) => {
      if (file === skipFile || !matches(content, file)) {
        return false;
      }
      found = file;
      return true;
    },
    {
      // The root can serve any package, so its scan covers the whole workspace.
      crossPackageBoundaries: isRoot,
      extensions: CODE_EXTENSIONS,
      fileNamePattern: TEXT_FILES,
      // Git hooks and files such as `Dockerfile` can run the CLI.
      includeExtensionless: true,
      includePackageReferences: true,
    },
  );
  if (found === undefined) {
    return undefined;
  }
  return path.basename(found) === 'package.json'
    ? `\`scripts\` in ${displayRelative(found)}`
    : displayRelative(found);
}

function varlockUse(dir: string, isRoot: boolean, schema: string | undefined): string | undefined {
  const plugins = [...installedPackages(readPackageJsonIfExists(path.join(dir, 'package.json')))]
    .filter((name) => name.startsWith('@varlock/') && name !== VITE_INTEGRATION)
    .toSorted();
  if (plugins.length > 0) {
    return `${plugins.join(', ')} ${plugins.length === 1 ? 'needs' : 'need'} it`;
  }
  if (schema !== undefined && OTHER_PLUGIN.test(schema)) {
    return `${DOTENV_SCHEMA_FILE} loads another varlock plugin`;
  }
  const file = findUse(
    dir,
    isRoot,
    (content, filePath) =>
      CODE_EXTENSIONS.has(path.extname(filePath))
        ? VARLOCK_MODULE_REFERENCE.test(content)
        : VARLOCK_COMMAND.test(content),
    generatedTypesFile(dir, schema),
  );
  return file === undefined ? undefined : `${file} still uses it`;
}

function bundledVarlockVersion(): string | undefined {
  try {
    return resolveVarlockPackage().version;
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
 * Move a varlock Vite setup to the varlock support that Vite+ bundles:
 *
 * - Remove `varlockVitePlugin()` without options from the Vite config.
 * - Switch `@generateTsTypes(...)` in `.env.schema` to `@plugin(vite-plus)
 *   @generateVitePlusTypes(...)` with the same options, so that the types
 *   also apply to `ENV` from `vite-plus/dotenv`.
 * - Remove `@varlock/vite-integration`, and `varlock` when nothing else uses
 *   them.
 *
 * The schema keeps its sensitivity and environment settings, so the project
 * loads the same values as before.
 */
export function migrateVarlockToVitePlus(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
  report?: MigrationReport,
) {
  let changed = false;
  let dependencyRemoved = false;
  const version = bundledVarlockVersion();
  for (const dir of varlockProjectDirs(rootDir, packages)) {
    const isRoot = dir === rootDir;
    for (const file of viteConfigFiles(dir)) {
      const source = fs.readFileSync(file, 'utf8');
      const result = removeVarlockVitePlugin(file, source);
      if (result.source !== source) {
        fs.writeFileSync(file, result.source);
        changed = true;
      }
      if (result.kept > 0) {
        addMigrationWarning(
          report,
          `Kept ${VITE_PLUGIN_EXPORT}(...) in ${displayRelative(file)}: Vite+ adds the varlock integration without options, so both would run. Remove the call, or set \`dotenv: { schema: false }\` to keep only yours.`,
        );
      }
    }

    const schemaFile = path.join(dir, DOTENV_SCHEMA_FILE);
    let schema = fs.existsSync(schemaFile) ? fs.readFileSync(schemaFile, 'utf8') : undefined;
    if (schema !== undefined) {
      const adopted = adoptVitePlusTypeGenerator(schema);
      if (adopted !== schema) {
        fs.writeFileSync(schemaFile, adopted);
        schema = adopted;
        changed = true;
      }
    }

    const packageJsonPath = path.join(dir, 'package.json');
    const installed = installedPackages(readPackageJsonIfExists(packageJsonPath));
    if (installed.has(VITE_INTEGRATION)) {
      const use = findUse(dir, isRoot, (content, file) =>
        CODE_EXTENSIONS.has(path.extname(file)) ? VITE_INTEGRATION_REFERENCE.test(content) : false,
      );
      if (use === undefined) {
        dependencyRemoved =
          removeDependency(packageJsonPath, VITE_INTEGRATION) || dependencyRemoved;
      } else {
        addMigrationWarning(
          report,
          `Kept the ${VITE_INTEGRATION} dependency in ${displayRelative(packageJsonPath)}: ${use} still uses it.`,
        );
      }
    }
    if (installed.has(VARLOCK)) {
      const use = varlockUse(dir, isRoot, schema);
      if (use === undefined) {
        dependencyRemoved = removeDependency(packageJsonPath, VARLOCK) || dependencyRemoved;
      } else {
        const versionAdvice =
          version === undefined ? '' : ` Keep it at ${version}, the version that Vite+ bundles.`;
        addMigrationWarning(
          report,
          `Kept the ${VARLOCK} dependency in ${displayRelative(packageJsonPath)}: ${use}.${versionAdvice}`,
        );
      }
    }
  }
  changed ||= dependencyRemoved;
  if (report && changed) {
    report.varlockMigrated = true;
  }
  return { changed, dependencyRemoved };
}

export async function confirmVarlockMigration(interactive: boolean): Promise<boolean> {
  if (interactive) {
    const confirmed = await promptConfirm({
      message:
        'Migrate the varlock setup to Vite+?\n  ' +
        styleText(
          'gray',
          'Vite+ bundles varlock and its Vite integration, and loads `.env.schema` itself. `varlockVitePlugin()` leaves the Vite config, the schema types also cover `ENV` from `vite-plus/dotenv`, and the varlock dependencies are removed once nothing uses them.',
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
