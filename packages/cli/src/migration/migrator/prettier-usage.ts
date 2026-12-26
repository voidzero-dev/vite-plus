import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { parse as parseJsonc } from 'jsonc-parser';
import { coerce } from 'verkit';
import { parse as parseYaml } from 'yaml';

import type { WorkspacePackage } from '../../types/index.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { isPlainObject } from '../../utils/json-value.ts';
import { editJsonFile } from '../../utils/json.ts';
import { detectPackageMetadata } from '../../utils/package.ts';
import { displayRelative } from '../../utils/path.ts';
import { PRETTIER_CONFIG_FILES } from '../detector.ts';
import type { RetainedDevDependencies } from '../migrator.ts';
import {
  getWorkspaceProjectPaths,
  isInDirectory,
  isPrettierEcosystemDep,
  ProjectFileLinks,
  QUOTED_STRING,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import { MODULE_REFERENCE_START, readPackageJsonIfExists, warnMigration } from './shared.ts';

type Workspace = { rootDir: string; packages?: Array<WorkspacePackage> };

const PRETTIER_CONFIG_FILE_NAMES: ReadonlySet<string> = new Set(PRETTIER_CONFIG_FILES);
const MODULE_REFERENCE_RE = new RegExp(MODULE_REFERENCE_START + /[^'"`]*/.source, 'g');
const IMPORTS_SHARED_CONFIG_RE = new RegExp(
  MODULE_REFERENCE_START + /(?:@[^/'"`]+\/)?prettier-config\b/.source,
);
// An option such as `plugins: [...]`, `{ plugins }`, or `options.plugins = [...]`.
const PLUGINS_OPTION_RE = /plugins['"]?\s*[:=,}]/i;
// `resolveConfig()`, `getFileInfo()`, and Prettier's own CLI.
const READS_PRETTIER_CONFIG_RE =
  /\b(?:resolveConfig|getFileInfo)|\bprettier\/(?:bin|internal|package\.json)/;

/** What the project files that still import Prettier can need from it after the migration. */
export interface PrettierUsage {
  /** The packages with a file or a script that uses Prettier. */
  userDirs: ReadonlySet<string>;
  /** The packages with a Prettier config that code can read. */
  configReaderDirs: ReadonlySet<string>;
  /** The files that can give Prettier the names of its plugins, each with the names in it. */
  named: ReadonlyMap<string, ReadonlySet<string>>;
  /** The Prettier configs that code can read, each with the packages that it can load. */
  configs: Map<string, ReadonlySet<string>>;
}

export function scanPrettierUsage(
  workspace: Workspace,
  importers: ReadonlySet<string>,
): PrettierUsage {
  const projectDirs = getWorkspaceProjectPaths(workspace);
  const packages = new Map<string, RegExp>();
  let findsPlugins = false;
  for (const dir of projectDirs) {
    const { devDependencies = {} } = readPackageJsonIfExists(path.join(dir, 'package.json')) ?? {};
    for (const name of Object.keys(devDependencies)) {
      // Imports decide which package.json keeps Prettier itself.
      if (isPrettierEcosystemDep(name) && name !== 'prettier' && name !== '@types/prettier') {
        const escaped = name.replaceAll('.', String.raw`\.`);
        // A subpath such as `@acme/prettier-plugin/entry` counts too.
        packages.set(name, new RegExp(`(?<![\\w.-]|@[\\w.-]+/)${escaped}(?![\\w.-])`));
      }
    }
    if (devDependencies.prettier) {
      const version = detectPackageMetadata(dir, 'prettier')?.version ?? devDependencies.prettier;
      // Before version 3, Prettier loads each plugin that it finds in node_modules.
      findsPlugins ||= (coerce(version)?.major ?? 3) < 3;
    }
  }
  const allPackages = new Set(packages.keys());
  function namedPackages(content: string): Set<string> {
    if (!content.includes('prettier')) {
      return new Set();
    }
    if (IMPORTS_SHARED_CONFIG_RE.test(content)) {
      return allPackages;
    }
    // Node.js resolves an import from the file, and the import scan keeps its package.
    const strings = content.replaceAll(MODULE_REFERENCE_RE, '');
    return new Set([...allPackages].filter((name) => packages.get(name)?.test(strings)));
  }

  const named = new Map<string, ReadonlySet<string>>();
  const configs = new Map<string, ReadonlySet<string>>();
  const pluginFiles: Array<string> = [];
  const readers: Array<string> = [];
  const links = new ProjectFileLinks(
    workspace,
    (content, file) => {
      named.set(file, findsPlugins && importers.has(file) ? allPackages : namedPackages(content));
      if (PRETTIER_CONFIG_FILE_NAMES.has(path.basename(file))) {
        configs.set(
          file,
          isPrettierConfigData(file, content) ? namedPackages(content) : allPackages,
        );
      } else if (PLUGINS_OPTION_RE.test(content)) {
        pluginFiles.push(file);
      }
      if (READS_PRETTIER_CONFIG_RE.test(content)) {
        readers.push(file);
      }
    },
    (dir, { prettier }: DependencyBag & { prettier?: JsonValue }) => {
      if (prettier) {
        configs.set(
          path.join(dir, 'package.json'),
          isPlainObject(prettier) ? namedPackages(JSON.stringify(prettier)) : allPackages,
        );
      }
    },
  );

  // An import in a package.json script belongs to the package.
  const users = links.usersOf([...importers].flatMap((file) => [file, links.projectOf(file)]));
  const used = links.loadedFrom([...users].filter((node) => named.has(node)));
  const usedReaders = readers.filter((file) => used.has(file));
  const configReaders = links.usersOf(usedReaders);
  // Code of the root can read the config of any package.
  const configReaderDirs = configReaders.has(workspace.rootDir)
    ? projectDirs
    : [...configReaders].flatMap((node) =>
        named.has(node) ? findNamedProjects(node, links.projectOf(node), projectDirs) : [node],
      );
  return {
    userDirs: new Set(projectDirs.filter((dir) => users.has(dir))),
    configReaderDirs: new Set(configReaderDirs),
    named: new Map(
      Array.from(links.loadedFrom([...used, ...pluginFiles]), (file) => [
        file,
        named.get(file) ?? new Set(),
      ]),
    ),
    configs: usedReaders.length > 0 ? configs : new Map<string, ReadonlySet<string>>(),
  };
}

/** The workspace packages with files that a path or a glob in `file` can lead to. */
function findNamedProjects(
  file: string,
  project: string,
  [rootDir, ...packageDirs]: ReadonlyArray<string>,
): Array<string> {
  const content = fs.readFileSync(file, 'utf8').replaceAll(MODULE_REFERENCE_RE, '');
  return Array.from(content.matchAll(QUOTED_STRING), ([, value]) => {
    // The start of a glob or a template, as in `packages/*/src`, can lead to more packages.
    const [start] = value.split(/[*{$]/, 1);
    const targets = [path.dirname(file), project, rootDir].map((base) => path.resolve(base, start));
    return packageDirs.filter((dir) =>
      targets.some(
        (target) =>
          target === dir ||
          isInDirectory(target, dir) ||
          (start !== value && isInDirectory(target, rootDir) && isInDirectory(dir, target)),
      ),
    );
  }).flat();
}

/**
 * Whether a Prettier config lists its options as data. A shared config or code can load any
 * plugin, and so can a config that is not valid.
 */
function isPrettierConfigData(file: string, content: string): boolean {
  switch (path.extname(file)) {
    case '.toml':
      return true;
    case '.json':
    case '.json5':
      return isPlainObject(parseJsonc(content));
    case '':
    case '.yaml':
    case '.yml':
      try {
        return isPlainObject(parseYaml(content));
      } catch {
        return false;
      }
    default:
      return false;
  }
}

/** Keep the plugins and shared configs that Prettier can load by name. */
export function keepPackagesLoadedByName(
  { userDirs, named, configs }: PrettierUsage,
  retained: RetainedDevDependencies,
): void {
  for (const [file, names] of [...configs, ...named]) {
    for (const name of names) {
      retained.keepLoadedByName(file, name, userDirs);
    }
  }
}

/** The file that a shared config in `package.json#prettier` loads, as Oxfmt resolves it. */
export function resolveSharedConfig(
  dir: string,
  { prettier }: { prettier?: unknown },
): string | undefined {
  if (typeof prettier !== 'string') {
    return undefined;
  }
  try {
    return createRequire(path.join(dir, 'package.json')).resolve(prettier);
  } catch {
    return undefined;
  }
}

/**
 * Workspace packages often repeat the shared config of the root in `package.json#prettier`.
 * The root `fmt` block replaces a copy that loads the same file, so remove it, unless code
 * still reads it. Migration does not convert other configs of workspace packages. Report the
 * shared ones that stay, and return their packages.
 */
export function removeSharedConfigCopies(
  workspace: Workspace,
  convertedConfig: string | undefined,
  usage: PrettierUsage | undefined,
  report?: MigrationReport,
): Array<{ file: string; name: string }> {
  const { rootDir } = workspace;
  const kept: Array<{ file: string; name: string }> = [];
  const warnings = new Map<string, { config: string; reason: string; files: Array<string> }>();
  for (const dir of getWorkspaceProjectPaths(workspace)) {
    const file = path.join(dir, 'package.json');
    if (dir === rootDir || !fs.existsSync(file)) {
      continue;
    }
    editJsonFile<{ prettier?: unknown }>(file, (pkg) => {
      const config = pkg.prettier;
      if (typeof config !== 'string') {
        return undefined;
      }
      const isCopy = !!convertedConfig && resolveSharedConfig(dir, pkg) === convertedConfig;
      if (isCopy && !usage?.configReaderDirs.has(dir)) {
        delete pkg.prettier;
        usage?.configs.delete(file);
        return pkg;
      }
      const reason = isCopy
        ? 'Project code that uses Prettier can still read it.'
        : 'Migration converts only the Prettier config in the workspace root.';
      const warning = warnings.get(config + reason) ?? { config, reason, files: [] };
      warning.files.push(displayRelative(file, rootDir));
      warnings.set(config + reason, warning);
      const [name] = /^(?:@[^/]+\/)?[^/]+/.exec(config) ?? [];
      if (name) {
        kept.push({ file, name });
      }
      return undefined;
    });
  }
  for (const { config, reason, files } of warnings.values()) {
    warnMigration(`Kept the Prettier config ${config} of ${files.join(', ')}. ${reason}`, report);
  }
  return kept;
}
