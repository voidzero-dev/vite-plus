import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';

import { resolveRolldown } from './resolve-rolldown.ts';
import { VITE_PLUS_CORE_NAME, coreAliasVersion } from './utils/constants.ts';
import { isObjectValue } from './utils/json-value.ts';
import { readJsonFile } from './utils/json.ts';
import { readNearestPackageJson } from './utils/package.ts';
import { isSamePath } from './utils/path.ts';

/**
 * Check that a resolved `vite` is the core package, at `expectedVersion` when
 * one is given. Returns the core version.
 */
function checkCoreVersion(
  packageJsonPath: string,
  expectedVersion: string | undefined,
  hint = '',
): string | undefined {
  const pkg = readJsonFile(packageJsonPath);
  if (
    pkg.name !== VITE_PLUS_CORE_NAME ||
    (expectedVersion !== undefined && pkg.version !== expectedVersion)
  ) {
    const expected =
      expectedVersion === undefined
        ? VITE_PLUS_CORE_NAME
        : `${VITE_PLUS_CORE_NAME}@${expectedVersion}`;
    throw new Error(
      `Expected ${expected}, but found ${typeof pkg.name === 'string' ? pkg.name : JSON.stringify(pkg.name)}@${typeof pkg.version === 'string' ? pkg.version : JSON.stringify(pkg.version)} at ${packageJsonPath}. ` +
        `Run \`vp migrate\` to align the Vite alias, then run \`vp install\`.${hint}`,
    );
  }
  return typeof pkg.version === 'string' ? pkg.version : undefined;
}

/**
 * Read the core version that the selected CLI pins through its `vite` alias.
 * The core version encodes the bundled Vite version, so it differs from the
 * CLI version (rfcs/core-version-alignment.md). Packing turns the repository's
 * `workspace:` spec into the exact alias. Any other spec pins no version.
 */
function readAliasCoreVersion(cliPackageJsonPath: string): string | undefined {
  const { dependencies } = readJsonFile(cliPackageJsonPath);
  return coreAliasVersion(
    isObjectValue(dependencies) && typeof dependencies.vite === 'string'
      ? dependencies.vite
      : undefined,
  );
}

/**
 * Find the manifest of the `vite` that an ESM import in `cwd` resolves. This
 * lookup ignores NODE_PATH, as ESM does. `require.resolve` reads it, and the
 * `vp` shims of pnpm set it.
 */
function findProjectVite(cwd: string): string | undefined {
  for (let directory = cwd; ; directory = dirname(directory)) {
    const manifest = join(directory, 'node_modules', 'vite', 'package.json');
    if (basename(directory) !== 'node_modules' && existsSync(manifest)) {
      return realpathSync(manifest);
    }
    if (directory === dirname(directory)) {
      return undefined;
    }
  }
}

/**
 * Find the manifest of the project's own `vite` when the nearest package
 * declares one. npm can hoist an upstream Vite peer even when the project only
 * declares `vite-plus`.
 */
function findDeclaredVite(cwd: string): string | undefined {
  const projectPackage = readNearestPackageJson(cwd);
  const declaresVite = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ].some((field) => {
    const dependencies = projectPackage?.[field];
    return isObjectValue(dependencies) && Object.hasOwn(dependencies, 'vite');
  });
  return declaresVite ? findProjectVite(cwd) : undefined;
}

/**
 * Find an upstream Vite that replaces the core for the CLI and the project.
 *
 * Ecosystem CI overrides every `vite` dependency, so both resolve one package
 * and share its API identities. A project can also have no `vite` of its own.
 * Returns the manifest path of the CLI's package. A partial override, separate
 * copies, the core, and other Vite distributions return `undefined`.
 */
export function findSharedUpstreamVite(
  cwd: string,
  modulePath = import.meta.url,
): string | undefined {
  let packageJsonPath: string;
  try {
    packageJsonPath = createRequire(modulePath).resolve('vite/package.json');
  } catch {
    // `resolveCore` reports a missing CLI dependency.
    return undefined;
  }
  const projectVite = findProjectVite(cwd) ?? packageJsonPath;
  return isSamePath(projectVite, packageJsonPath) && readJsonFile(packageJsonPath).name === 'vite'
    ? packageJsonPath
    : undefined;
}

/**
 * Check that the CLI's own `vite` is the core that its alias pins. The error for
 * another package ends with `hint`.
 */
function checkCliCore(
  modulePath: string,
  hint?: string,
): { packageJsonPath: string; version: string | undefined } {
  const cliRequire = createRequire(modulePath);
  let corePackageJsonPath: string;
  try {
    corePackageJsonPath = cliRequire.resolve('vite/package.json');
  } catch (error) {
    throw new Error('Could not resolve the bundled Vite dependency. Run `vp install`.', {
      cause: error,
    });
  }
  // Read the selected CLI's installed manifest. A static JSON import is inlined
  // during the build, before CI and preview packers can stamp a new version.
  const version = checkCoreVersion(
    corePackageJsonPath,
    readAliasCoreVersion(cliRequire.resolve('vite-plus/package.json')),
    hint,
  );
  return { packageJsonPath: corePackageJsonPath, version };
}

/**
 * Resolve the same core dependency as the CLI's static `vite` re-exports. With
 * `useProjectVite`, another Vite in the project is a partial override and fails.
 */
export function resolveCore(
  cwd = process.cwd(),
  modulePath = import.meta.url,
  useProjectVite = false,
): string {
  const core = checkCliCore(
    modulePath,
    findSharedUpstreamVite(cwd, modulePath) === undefined
      ? ''
      : ' To run this Vite, set `VP_USE_PROJECT_VITE=1`.',
  );
  // The project's core must match the core that the CLI resolves, so a stale
  // project core also fails when the CLI alias pins no version.
  const projectVite = useProjectVite ? findProjectVite(cwd) : findDeclaredVite(cwd);
  if (projectVite && projectVite !== core.packageJsonPath) {
    checkCoreVersion(projectVite, core.version);
  }

  return createRequire(modulePath).resolve('vite');
}

function isCoreManifest(packageJsonPath: string): boolean {
  return readJsonFile(packageJsonPath).name === VITE_PLUS_CORE_NAME;
}

/**
 * Check the Vite that supplies Rolldown to `vp pack`. An override can replace
 * the CLI's own core with another Vite. A core must have the pinned version,
 * and a stale core in the project also fails. Another Vite in the project does
 * not, because the pack entry does not load it.
 */
export function checkPackVite(cwd: string, modulePath: string): void {
  resolveRolldown('rolldown', modulePath);
  if (!isCoreManifest(createRequire(modulePath).resolve('vite/package.json'))) {
    return;
  }
  const core = checkCliCore(modulePath);
  const projectVite = findDeclaredVite(cwd);
  if (projectVite && projectVite !== core.packageJsonPath && isCoreManifest(projectVite)) {
    checkCoreVersion(projectVite, core.version);
  }
}
