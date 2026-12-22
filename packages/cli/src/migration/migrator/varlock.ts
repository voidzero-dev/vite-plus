import fs from 'node:fs';
import path from 'node:path';
import { styleText } from 'node:util';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';

import { findEnvFiles } from '../../dotenv/env-files.ts';
import { environmentNote } from '../../dotenv/init-report.ts';
import type { AddWorkspace } from '../../dotenv/varlock.ts';
import {
  addVarlockCommand,
  DOTENV_SCHEMA_FILE,
  INSTALL_FIELDS,
  otherLoadPaths,
  supportedVarlockRange,
  varlockRangeWarning,
} from '../../dotenv/varlock.ts';
import { vitePlusIntegration } from '../../dotenv/vite-config.ts';
import type { WorkspacePackage } from '../../types/index.ts';
import { confirm as promptConfirm } from '../../utils/cli-prompts.ts';
import { VITE_CONFIG_FILES, VITEST_CONFIG_FILES } from '../../utils/constants.ts';
import { editJsonFile, readJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { getWorkspaceProjectPaths, sourceTreeMatches } from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import { addMigrationWarning } from '../report.ts';
import type { EnvUse } from '../varlock/env-reads.ts';
import {
  AUTO_LOAD,
  migrateViteConfig,
  VITE_INTEGRATION,
  VITE_PLUGIN,
} from '../varlock/vite-config.ts';
import type { DependencyBag } from './shared.ts';
import { findDeclaredSpec, readPackageJsonIfExists } from './shared.ts';

const VARLOCK = 'varlock';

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

/** The Vite and Vitest configs in `dir`. `vp test` prefers a Vitest config, which can have the plugin too. */
function configFiles(dir: string): Array<string> {
  return [...VITE_CONFIG_FILES, ...VITEST_CONFIG_FILES].flatMap((name) => {
    const file = path.join(dir, name);
    return fs.existsSync(file) ? [file] : [];
  });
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
  return configFiles(dir).filter((file) => {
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
    const configs = configFiles(dir).filter(importsViteIntegration);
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

/** Say why the config got `import 'varlock/auto-load'`, and what it costs. */
function autoLoadWarning(config: string, { reason, unsure }: EnvUse): string {
  const use = unsure
    ? `${reason}, so the migration cannot tell if the config needs values of ${DOTENV_SCHEMA_FILE} when it loads. Vite+ loads them only after the config.`
    : `${reason}, and Vite+ loads ${DOTENV_SCHEMA_FILE} only after the config.`;
  const advice = unsure ? ' Remove the import if it needs none.' : '';
  return `Added \`import '${AUTO_LOAD}'\` to ${config}: ${use} Commands that evaluate the config, such as \`vp check\`, can now fail when the env config is invalid.${advice}`;
}

/**
 * Name the env files in `root` that only the Vite commands load. Vite+ gives the
 * Vite mode to varlock as the environment, and `varlockVitePlugin()` does not.
 */
function environmentWarning(root: string): string | undefined {
  const file = path.join(root, DOTENV_SCHEMA_FILE);
  if (otherLoadPaths(root) !== undefined || !fs.existsSync(file)) {
    return undefined;
  }
  const [note] = environmentNote(findEnvFiles(root), fs.readFileSync(file, 'utf8'), true);
  return (
    note &&
    `Before, \`${VITE_PLUGIN}()\` loaded no env file of an environment, because ${displayRelative(file)} sets no \`@currentEnv\`. ${note}`
  );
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
 * - Remove `varlockVitePlugin()` from the Vite and Vitest configs, and move its
 *   `ssrInjectMode` option to `dotenv` (`migrateViteConfig`).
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
  const packageNames = new Set(packages?.map(({ name }) => name));
  // Two passes: the scan for a use of the integration reads the whole
  // workspace for the root package, so every config must have its new source
  // before the first scan. In one pass, a root that declares the dependency
  // for the config of a package kept it until a second run.
  for (const dir of dirs) {
    const packageJsonPath = path.join(dir, 'package.json');
    const packageJson = readPackageJsonIfExists(packageJsonPath);
    const manifest = packageJson && { ...packageJson, name: packageName(packageJsonPath) };
    for (const file of configFiles(dir).filter(importsViteIntegration)) {
      const name = displayRelative(file);
      const result = migrateViteConfig(file, fs.readFileSync(file, 'utf8'), {
        dir,
        importsVitePlus: (module) => importsVitePlus(module, manifest),
        packageNames,
      });
      if (result.action === 'keep') {
        addMigrationWarning(report, `Kept ${VITE_PLUGIN}(...) in ${name}: ${result.reason}`);
      } else if (result.action === 'rewrite') {
        fs.writeFileSync(file, result.source);
        changed = true;
        if (result.autoLoad !== undefined) {
          addMigrationWarning(report, autoLoadWarning(name, result.autoLoad));
        }
        const integration = vitePlusIntegration(file, result.source, dir);
        const warning =
          integration.state === 'loads' ? environmentWarning(integration.schemaRoot) : undefined;
        if (warning !== undefined) {
          addMigrationWarning(report, warning);
        }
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
    return await promptConfirm({
      message:
        'Migrate the varlock setup to Vite+?\n  ' +
        styleText(
          'gray',
          'Vite+ adds the varlock Vite integration for `.env.schema` itself. `varlockVitePlugin()` leaves the Vite config and `@varlock/vite-integration` leaves the dependencies. `varlock` and `.env.schema` stay as they are.',
        ),
      initialValue: true,
    });
  }
  promptLog.info('varlock Vite integration detected. Auto-migrating to Vite+...');
  return true;
}
