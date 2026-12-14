import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { VITE_PLUS_NAME } from './constants.ts';
import type { JsonObject } from './json-value.ts';
import { readJsonFile } from './json.ts';
import { fetchNpmResource, getNpmRegistry } from './npm-config.ts';

/** Split `@scope/name@1.0.0` or `name@file:a.tgz` into the name and the rest. */
export function splitPackageSpecifier(specifier: string): { name: string; version: string } {
  const at = specifier.indexOf('@', specifier.startsWith('@') ? 1 : 0);
  return at > 0
    ? { name: specifier.slice(0, at), version: specifier.slice(at + 1) }
    : { name: specifier, version: '' };
}

export function getScopeFromPackageName(packageName: string): string {
  if (packageName.startsWith('@')) {
    return packageName.split('/')[0];
  }
  return '';
}

interface PackageMetadata {
  name: string;
  version: string | undefined;
  path: string;
}

function findOwningPackageJson(resolvedPath: string, packageName: string): string | undefined {
  let currentDir: string;
  try {
    currentDir = fs.statSync(resolvedPath).isDirectory()
      ? resolvedPath
      : path.dirname(resolvedPath);
  } catch {
    return undefined;
  }
  while (currentDir !== path.dirname(currentDir)) {
    const candidate = path.join(currentDir, 'package.json');
    if (fs.existsSync(candidate)) {
      try {
        const candidatePkg = readJsonFile(candidate);
        if (candidatePkg.name === packageName) {
          return candidate;
        }
      } catch {
        // Keep walking: this may be an unrelated or malformed nested manifest.
      }
    }
    currentDir = path.dirname(currentDir);
  }
  return undefined;
}

function resolvePackageJsonWithNode(
  require: ReturnType<typeof createRequire>,
  packageName: string,
): string | undefined {
  try {
    return require.resolve(`${packageName}/package.json`);
  } catch {
    // Packages with an exports map often do not expose `./package.json`.
  }
  // Read installed manifests independently of public entry points. Import-only
  // exports and workspace packages whose dist is not built still have metadata.
  for (const searchPath of require.resolve.paths(packageName) ?? []) {
    const candidate = path.join(searchPath, packageName, 'package.json');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  try {
    return findOwningPackageJson(require.resolve(packageName), packageName);
  } catch {
    return undefined;
  }
}

function findPnpApiPath(projectPath: string): string | undefined {
  let currentDir = path.resolve(projectPath);
  while (currentDir !== path.dirname(currentDir)) {
    const candidate = path.join(currentDir, '.pnp.cjs');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    currentDir = path.dirname(currentDir);
  }
  return undefined;
}

interface PnpApi {
  resolveToUnqualified(request: string, issuer: string): string;
  findPackageLocator?(location: string): { name: string; reference: string } | null;
  setup?(): void;
}

function isPnpApi(value: unknown): value is PnpApi {
  return (
    value !== null &&
    typeof value === 'object' &&
    'resolveToUnqualified' in value &&
    typeof value.resolveToUnqualified === 'function' &&
    (!('findPackageLocator' in value) || typeof value.findPackageLocator === 'function') &&
    (!('setup' in value) || typeof value.setup === 'function')
  );
}

export function detectPackageMetadata(
  projectPath: string,
  packageName: string,
): PackageMetadata | void {
  // Create require from the project path so resolution only searches the
  // project's dependencies, not the global installation's.
  const require = createRequire(path.join(projectPath, 'noop.js'));
  let pkgFilePath = resolvePackageJsonWithNode(require, packageName);
  if (!pkgFilePath) {
    const pnpApiPath = findPnpApiPath(projectPath);
    if (!pnpApiPath) {
      return;
    }
    try {
      const pnpApi: unknown = createRequire(pnpApiPath)(pnpApiPath);
      if (!isPnpApi(pnpApi)) {
        return;
      }
      const issuer = path.join(projectPath, 'noop.js');
      // The `.pnp.cjs` walk can climb above the project into an unrelated
      // ancestor's stale PnP data. Only trust an API that actually owns the
      // project path; activating a foreign one would install its resolution
      // hooks process-wide and corrupt every later resolution in this run.
      if (pnpApi.findPackageLocator && !pnpApi.findPackageLocator(issuer)) {
        return;
      }
      // Activating the generated API makes archive-backed Yarn cache paths
      // readable through Node's fs implementation as well.
      pnpApi.setup?.();
      const unqualified = pnpApi.resolveToUnqualified(packageName, issuer);
      pkgFilePath = findOwningPackageJson(unqualified, packageName);
      if (!pkgFilePath) {
        pkgFilePath = resolvePackageJsonWithNode(require, packageName);
      }
    } catch {
      return;
    }
  }
  if (!pkgFilePath) {
    return;
  }
  try {
    const pkg = readJsonFile(pkgFilePath);
    return {
      name: typeof pkg.name === 'string' ? pkg.name : packageName,
      version: typeof pkg.version === 'string' ? pkg.version : undefined,
      path: path.dirname(pkgFilePath),
    };
  } catch {
    return;
  }
}

/**
 * Read the nearest package.json file from the current directory up to the root directory.
 * @param currentDir - The current directory to start searching from.
 * @returns The package.json content as a JSON object, or null if no package.json is found.
 */
export function readNearestPackageJson(currentDir: string): JsonObject | null {
  do {
    const packageJsonPath = path.join(currentDir, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      return readJsonFile(packageJsonPath);
    }
    currentDir = path.dirname(currentDir);
  } while (currentDir !== path.dirname(currentDir));
  return null;
}

export function hasVitePlusDependency(
  pkg?: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } | null,
) {
  return Boolean(pkg?.dependencies?.[VITE_PLUS_NAME] || pkg?.devDependencies?.[VITE_PLUS_NAME]);
}

export function hasPackageManagerDeclaration(
  pkg?: { packageManager?: unknown; devEngines?: unknown } | null,
): boolean {
  if (!pkg) {
    return false;
  }
  if (Object.hasOwn(pkg, 'packageManager')) {
    return true;
  }
  return (
    typeof pkg.devEngines === 'object' &&
    pkg.devEngines !== null &&
    !Array.isArray(pkg.devEngines) &&
    Object.hasOwn(pkg.devEngines, 'packageManager')
  );
}

/**
 * Check if an npm package exists on its resolved registry.
 * Returns true if the package exists or if the check could not be performed (network error, timeout).
 * Returns false only if the registry definitively responds with 404.
 */
export async function checkNpmPackageExists(packageName: string): Promise<boolean> {
  const atIndex = packageName.indexOf('@', 2);
  const name = atIndex === -1 ? packageName : packageName.slice(0, atIndex);
  const scope = getScopeFromPackageName(name);
  try {
    const response = await fetchNpmResource(`${getNpmRegistry(scope)}/${name}`, {
      method: 'HEAD',
      timeoutMs: 3000,
    });
    return response.status !== 404;
  } catch {
    return true; // Network error or timeout - let the package manager handle it
  }
}
