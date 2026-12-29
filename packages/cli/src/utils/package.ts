import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { VITE_PLUS_NAME } from './constants.ts';
import type { JsonObject } from './json-value.ts';
import { isJsonObject, isObjectValue } from './json-value.ts';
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

export function detectPackageMetadata(
  projectPath: string,
  packageName: string,
): PackageMetadata | void {
  // Resolve from the project, but never load its .pnp.cjs to find missing
  // metadata. Loading it would execute project code even during --version.
  const require = createRequire(path.join(projectPath, 'noop.js'));
  const pkgFilePath = resolvePackageJsonWithNode(require, packageName);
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

export function isVitePlusDeclaredInAncestors(cwd: string): boolean {
  let currentDir = path.resolve(cwd);
  while (true) {
    const packageJsonPath = path.join(currentDir, 'package.json');
    try {
      const pkg = readJsonFile(packageJsonPath);
      if (hasVitePlusDependency(pkg)) {
        return true;
      }
    } catch {
      // no package.json at this level
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }
  return false;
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

/** What the registry reports for a version of a package. */
export interface PublishedRelease {
  version?: string;
  /** `engines.node`. */
  nodeRange?: string;
}

/**
 * Read the version and `engines.node` that the registry reports for a tag or an exact version.
 * Without a version, it reads `latest`.
 *
 * Returns no values when the registry gives no answer. Registries serve the
 * metadata of one version or tag, not of a range such as `create-app@^1`.
 */
export async function fetchPublishedRelease(specifier: string): Promise<PublishedRelease> {
  const { name, version } = splitPackageSpecifier(specifier);
  const registry = getNpmRegistry(getScopeFromPackageName(name));
  try {
    const response = await fetchNpmResource(
      `${registry}/${name}/${encodeURIComponent(version || 'latest')}`,
      { headers: { accept: 'application/json' }, timeoutMs: 3000 },
    );
    const manifest: unknown = response.ok ? await response.json() : undefined;
    if (!isJsonObject(manifest)) {
      return {};
    }
    const range = isObjectValue(manifest.engines) ? manifest.engines.node : undefined;
    return {
      version: typeof manifest.version === 'string' ? manifest.version : undefined,
      nodeRange: typeof range === 'string' ? range : undefined,
    };
  } catch {
    return {};
  }
}
