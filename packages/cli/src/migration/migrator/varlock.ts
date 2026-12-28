import fs from 'node:fs';
import path from 'node:path';
import { styleText } from 'node:util';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';

import { environmentsOf, findEnvFiles } from '../../dotenv/env-files.ts';
import { environmentNote } from '../../dotenv/init-report.ts';
import { envFileDirectories, schemaFiles } from '../../dotenv/process-schema.ts';
import type { AddWorkspace } from '../../dotenv/varlock.ts';
import {
  addVarlockCommand,
  DOTENV_SCHEMA_FILE,
  environmentSelector,
  INSTALL_FIELDS,
  schemaEntryFiles,
  supportedVarlockRange,
  varlockRangeWarning,
} from '../../dotenv/varlock.ts';
import { vitePlusIntegration } from '../../dotenv/vite-config.ts';
import type { WorkspacePackage } from '../../types/index.ts';
import { confirm as promptConfirm } from '../../utils/cli-prompts.ts';
import { VITE_CONFIG_FILES, VITEST_CONFIG_FILES } from '../../utils/constants.ts';
import { editJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import type { ScriptRunnerDetectionOptions } from '../migrator.ts';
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
import {
  CODE_EXTENSIONS,
  findDeclaredSpec,
  readPackageJsonIfExists,
  RETENTION_SCAN_SKIP_DIRS,
} from './shared.ts';

const VARLOCK = 'varlock';
const LAZY_PLUGINS = 'lazyPlugins';

const VITE_INTEGRATION_REFERENCE = /['"`]@varlock\/vite-integration(?:\/[^'"`]*)?['"`]/;

function installs(pkg: DependencyBag | undefined, name: string): boolean {
  return INSTALL_FIELDS.some((field) => pkg?.[field]?.[name] !== undefined);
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

/** Whether the config `file` in `dir` sets `dotenv.schema` to `false`: the project keeps its own integration there. */
function keepsOwnIntegration(file: string, dir: string): boolean {
  try {
    return vitePlusIntegration(file, fs.readFileSync(file, 'utf8'), dir).state === 'off';
  } catch {
    return false;
  }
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
      own: configs.filter((file) => keepsOwnIntegration(file, dir)),
      installed: installs(
        readPackageJsonIfExists(path.join(dir, 'package.json')),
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

/** The configs in `dir` that import the integration, and the other ones. */
function splitConfigs(dir: string) {
  const files = configFiles(dir);
  const configs = files.filter(importsViteIntegration);
  return { configs, otherConfigs: files.filter((file) => !configs.includes(file)) };
}

/**
 * Whether a project registers varlock's Vite integration itself. Vite+
 * bundles the integration and adds it for `.env.schema`. Without
 * `includeKeptUses`, a setup that migration keeps with a warning does not count.
 */
export function detectVarlockProject(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
  { includeKeptUses = true }: ScriptRunnerDetectionOptions = {},
): boolean {
  const { dirs } = varlockProjects(rootDir, packages);
  if (includeKeptUses) {
    return dirs.length > 0;
  }
  const packageNames = new Set(packages?.map(({ name }) => name));
  const rewritesConfig = (dir: string) => {
    const { configs, otherConfigs } = splitConfigs(dir);
    return configs.some((file) => {
      const source = fs.readFileSync(file, 'utf8');
      const pkg = { dir, otherConfigs, packageNames };
      return migrateViteConfig(file, source, pkg).action === 'rewrite';
    });
  };
  const removesDependency = (dir: string) =>
    installs(readPackageJsonIfExists(path.join(dir, 'package.json')), VITE_INTEGRATION) &&
    findIntegrationUse(dir, dir === rootDir) === undefined;
  return dirs.some(rewritesConfig) || dirs.some(removesDependency);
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
 * Name the env files that the project loads only now, with the schema of `root`.
 * Vite+ gives the Vite mode to varlock as the environment, and
 * `varlockVitePlugin()` does not.
 */
function environmentWarning(root: string): string | undefined {
  if (environmentSelector(schemaFiles(root)) !== undefined) {
    return undefined;
  }
  const files = envFileDirectories(root).flatMap((directory) =>
    environmentsOf(findEnvFiles(directory)).map((environment) =>
      displayRelative(path.join(directory, `.env.${environment}`)),
    ),
  );
  const [note] = environmentNote(files, true);
  return (
    note &&
    `Before, \`${VITE_PLUGIN}()\` loaded no env file of an environment, because ${displayRelative(schemaEntryFiles(root)[0])} sets no \`@currentEnv\`. ${note}`
  );
}

/** The first file in `dir` that uses the integration, as a reason to keep the dependency. */
function findIntegrationUse(dir: string, isRoot: boolean): string | undefined {
  let found: string | undefined;
  sourceTreeMatches(
    dir,
    (content, file) => {
      if (!VITE_INTEGRATION_REFERENCE.test(content)) {
        return false;
      }
      found = file;
      return true;
    },
    {
      // The root can serve any package, so its scan covers the whole workspace.
      crossPackageBoundaries: isRoot,
      extensions: CODE_EXTENSIONS,
      // The config can get the plugin from a helper in `build`, or from an alias in `imports`.
      includePackageReferences: true,
      skipDirs: RETENTION_SCAN_SKIP_DIRS,
    },
  );
  return found === undefined ? undefined : displayRelative(found);
}

function removeDependency(packageJsonPath: string, name: string): void {
  editJsonFile<DependencyBag>(packageJsonPath, (json) => {
    for (const field of INSTALL_FIELDS) {
      const dependencies = json[field];
      if (dependencies?.[name] !== undefined) {
        delete dependencies[name];
        if (Object.keys(dependencies).length === 0) {
          delete json[field];
        }
      }
    }
    return json;
  });
}

/**
 * Add `varlock` to `dependencies`. A project that got it only as a peer of
 * the integration would lose it with the integration.
 */
function addVarlockDependency(packageJsonPath: string): void {
  editJsonFile<DependencyBag>(packageJsonPath, (json) => {
    if (installs(json, VARLOCK)) {
      return undefined;
    }
    // Package managers keep `dependencies` sorted when they add one.
    const entries = Object.entries({ ...json.dependencies, [VARLOCK]: supportedVarlockRange() });
    json.dependencies = Object.fromEntries(entries.toSorted(([a], [b]) => (a < b ? -1 : 1)));
    return json;
  });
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
 * `.env.schema` stays unchanged. A warning names the env files that the project
 * loads only now (`environmentWarning`). `workspace` gives the package manager,
 * for the `vp add` command that a warning names.
 *
 * This runs after the rewrite of the imports, which can leave a config with the
 * `defineConfig` of `vite`, for example because of a lint rule. Vite+ does not
 * add its integration to such a config.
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
    const { configs, otherConfigs } = splitConfigs(dir);
    for (const file of configs) {
      const name = displayRelative(file);
      const source = fs.readFileSync(file, 'utf8');
      const result = migrateViteConfig(file, source, { dir, otherConfigs, packageNames });
      if (result.action === 'keep') {
        addMigrationWarning(report, `Kept ${VITE_PLUGIN}(...) in ${name}: ${result.reason}`);
      } else if (result.action === 'rewrite') {
        fs.writeFileSync(file, result.source);
        changed = true;
        if (report && source.includes(LAZY_PLUGINS) && !result.source.includes(LAZY_PLUGINS)) {
          // The rewrite before this step wrapped the plugin, so the summary would name the wrapper.
          report.wrappedPluginConfigCount = Math.max(0, report.wrappedPluginConfigCount - 1);
        }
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
    if (installs(packageJson, VITE_INTEGRATION)) {
      const use = findIntegrationUse(dir, isRoot);
      if (use === undefined) {
        removeDependency(packageJsonPath, VITE_INTEGRATION);
        addVarlockDependency(packageJsonPath);
        dependencyChanged = true;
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
