import fs from 'node:fs';
import path from 'node:path';

import type { ParseError } from 'jsonc-parser';
import { parse as parseJsonc } from 'jsonc-parser';
import { normalize, normalizeRange, satisfies } from 'verkit';
import { parseAllDocuments, parseDocument } from 'yaml';

import { PackageManager } from '../../types/index.ts';
import type { YamlMapping } from '../../utils/yaml-value.ts';
import { isYamlMapping } from '../../utils/yaml-value.ts';

function record(value: unknown): YamlMapping | undefined {
  return isYamlMapping(value) ? value : undefined;
}

function cacheParsedFiles<T>() {
  const locks = new Map<string, T | undefined>();
  return (file: string, parse: (source: string) => T) => {
    if (!locks.has(file)) {
      // Cache failed reads and parses too, until the next preflight.
      locks.set(file, undefined);
      try {
        locks.set(file, parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
      } catch {
        // Missing or malformed locks are not evidence of a runner version.
      }
    }
    return locks.get(file);
  };
}

/** Cache parsed manifests and Yarn's different lock format for one preflight. */
export function createLockfileReader() {
  return {
    manifest: cacheParsedFiles<YamlMapping | undefined>(),
    yarn: cacheParsedFiles<ReturnType<typeof parseYarnLockfile>>(),
  };
}
export type LockfileReader = ReturnType<typeof createLockfileReader>;

// The packages whose modern Yarn entries a preflight looks up.
const YARN_PACKAGES = [
  'vite-plus',
  'vitest',
  '@cloudflare/vitest-plugin',
  '@cloudflare/vitest-pool-workers',
];

function parseYarnLockfile(text: string) {
  if (/^__metadata:/m.test(text)) {
    const document = parseDocument(text);
    if (document.errors.length) {
      return undefined;
    }
    // A Yarn Berry lockfile can group several descriptors under one key.
    // Index them once per plan and reject conflicting matches.
    const entries = new Map<string, YamlMapping | undefined>();
    const workspaces = new Map<string, YamlMapping | undefined>();
    for (const [keys, value] of Object.entries(record(document.toJS()) ?? {})) {
      const entry = record(value);
      for (const key of keys.split(/,\s+/)) {
        if (key === entry?.resolution && key.includes('@workspace:')) {
          const relative = key.slice(key.indexOf('@workspace:') + '@workspace:'.length);
          workspaces.set(relative, workspaces.has(relative) ? undefined : entry);
        } else if (YARN_PACKAGES.some((name) => key.startsWith(`${name}@`))) {
          entries.set(key, entries.has(key) ? undefined : entry);
        }
      }
    }
    return { modern: true as const, entries, workspaces };
  }
  // Classic's quoted descriptor lists are YAML flow scalars, but its entry
  // bodies are not YAML. Read only the exact descriptor and version field.
  const entries: Array<{ keys: Array<unknown>; version: string | undefined }> = [];
  for (const block of text.split(/\r?\n(?=[^\s#])/)) {
    const [header] = block.split(/\r?\n/);
    if (!header.endsWith(':')) {
      continue;
    }
    const document = parseDocument(`[${header.slice(0, -1)}]`);
    const keys: unknown = document.errors.length ? undefined : document.toJS();
    if (Array.isArray(keys)) {
      entries.push({ keys, version: /^ {2}version "([^"]+)"\r?$/m.exec(block)?.[1] });
    }
  }
  return { modern: false as const, entries };
}

function resolveYarnNpmEntry(
  entries: Map<string, YamlMapping | undefined>,
  name: string,
  range: string,
  spec = range,
  packageName = name,
): { version: string; dependencies: YamlMapping | undefined } | undefined {
  // Yarn 3 omits npm: in dependency values but keeps it in lockfile keys.
  const prefix = `${packageName}@npm:`;
  let entry: YamlMapping | undefined;
  for (const key of [`${name}@${spec}`, `${prefix}${range}`]) {
    if (!entries.has(key)) {
      continue;
    }
    // Grouped keys can share an entry. Duplicate or conflicting keys are ambiguous.
    const candidate = entries.get(key);
    if (!candidate || (entry && entry !== candidate)) {
      return undefined;
    }
    entry = candidate;
  }
  if (typeof entry?.resolution !== 'string' || !entry.resolution.startsWith(prefix)) {
    return undefined;
  }
  const version = entry.resolution.slice(prefix.length);
  if (!normalize(version)) {
    return undefined;
  }
  const matches = normalizeRange(range)
    ? satisfies(version, range, { includePrerelease: true })
    : /^[\w.-]+$/.test(range);
  return matches ? { version, dependencies: record(entry.dependencies) } : undefined;
}

/** Return the project document of a pnpm lockfile. pnpm 12 can write a boot
 * document first, with pnpm itself and config dependencies under the same `.`
 * importer. The project's dependency graph is always the last document:
 * https://pnpm.io/lockfile. A parse error in any document rejects the lockfile. */
export function parsePnpmLockfile(source: string): YamlMapping | undefined {
  const documents = parseAllDocuments(source);
  if (documents.some((document) => document.errors.length)) {
    return undefined;
  }
  return record(documents.at(-1)?.toJS());
}

function declaredDependency(pkg: unknown, name: string): string | undefined {
  const manifest = record(pkg);
  for (const field of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    const spec = record(manifest?.[field])?.[name];
    if (typeof spec === 'string') {
      return spec;
    }
  }
  return undefined;
}

/** Follow this workspace's direct Vitest dependency or the runner bundled by vite-plus. */
export function lockedYarnWorkspaceVitestVersion(
  root: string,
  directory: string,
  name: 'vite-plus' | 'vitest',
  declaration: string,
  resolvedSpec: string,
  readLockfile: LockfileReader,
): string | undefined {
  const lock = readLockfile.yarn(path.join(root, 'yarn.lock'), parseYarnLockfile);
  if (!lock?.modern) {
    return undefined;
  }
  const relative = path.relative(root, directory).replaceAll('\\', '/') || '.';
  const owner = lock.workspaces.get(relative);
  const reference = record(owner?.dependencies)?.[name];
  const range = resolvedSpec.replace(/^npm:/, '');
  // The workspace keeps the catalog reference, but the package key uses its npm range.
  const matchesWorkspace = declaration.startsWith('catalog:')
    ? reference === declaration
    : reference === range || reference === `npm:${range}`;
  if (!matchesWorkspace) {
    return undefined;
  }
  const entry = resolveYarnNpmEntry(lock.entries, name, range);
  if (name === 'vitest') {
    return entry?.version;
  }
  const runner = entry?.dependencies?.vitest;
  return typeof runner === 'string'
    ? resolveYarnNpmEntry(lock.entries, 'vitest', runner.replace(/^npm:/, ''))?.version
    : undefined;
}

/** Read the version a pnpm lockfile records for a direct dependency. */
export function lockedPnpmVersion(
  root: string,
  directory: string,
  name: string,
  spec: string,
  readLockfile: LockfileReader,
): string | undefined {
  const lock = readLockfile.manifest(path.join(root, 'pnpm-lock.yaml'), parsePnpmLockfile);
  const relative = path.relative(root, directory).replaceAll('\\', '/') || '.';
  const importer = record(record(lock?.importers)?.[relative]);
  const entry = ['dependencies', 'devDependencies', 'optionalDependencies']
    .map((field) => record(record(importer?.[field])?.[name]))
    .find((value) => value?.specifier === spec);
  if (typeof entry?.version !== 'string') {
    return undefined;
  }
  // `1.4.2(vitest@4.1.12)`, or `@cloudflare/vitest-plugin@1.4.2(...)` for an alias.
  const reference = entry.version.split('(')[0];
  return normalize(reference.slice(reference.lastIndexOf('@') + 1)) ?? undefined;
}

/** Read the locked version of a direct dependency without installing or changing a lockfile.
 * Unsupported protocols, ambiguous layouts and stale entries remain unknown.
 * In particular, never infer a version from an unrelated transitive package.
 * `packageName` is the package that an `npm:` alias in `spec` may name. */
export function lockedDependencyVersion(
  root: string,
  directory: string,
  manager: PackageManager,
  name: string,
  spec: string,
  readLockfile: LockfileReader,
  packageName = name,
): string | undefined {
  const alias = `npm:${packageName}@`;
  const range = spec.startsWith(alias) ? spec.slice(alias.length) : spec;
  const validRange = normalizeRange(range);
  if (!validRange && !/^[\w.-]+$/.test(range)) {
    return undefined;
  }
  function valid(version: unknown): string | undefined {
    if (typeof version !== 'string' || !normalize(version)) {
      return undefined;
    }
    return !validRange || satisfies(version, range, { includePrerelease: true })
      ? version
      : undefined;
  }
  const relative = path.relative(root, directory).replaceAll('\\', '/');
  try {
    if (manager === PackageManager.npm) {
      const lock = readLockfile.manifest(
        path.join(
          root,
          fs.existsSync(path.join(root, 'npm-shrinkwrap.json'))
            ? 'npm-shrinkwrap.json'
            : 'package-lock.json',
        ),
        (source) => record(JSON.parse(source)),
      );
      const packages = record(lock?.packages);
      if (!packages) {
        // npm v1 locks have no importer specifiers to prove this direct edge.
        return undefined;
      }
      if (declaredDependency(packages[relative], name) !== spec) {
        return undefined;
      }
      let owner = relative;
      while (true) {
        const entry = record(packages[path.posix.join(owner, 'node_modules', name)]);
        if (entry) {
          return !entry.link && (entry.name ?? name) === packageName
            ? valid(entry.version)
            : undefined;
        }
        if (!owner) {
          return undefined;
        }
        const parent = path.posix.dirname(owner);
        owner = parent === '.' ? '' : parent;
      }
    }
    if (manager === PackageManager.yarn) {
      const lock = readLockfile.yarn(path.join(root, 'yarn.lock'), parseYarnLockfile);
      if (!lock) {
        return undefined;
      }
      if (lock.modern) {
        return resolveYarnNpmEntry(lock.entries, name, range, spec, packageName)?.version;
      }
      const matches: Array<string> = [];
      for (const { keys, version } of lock.entries) {
        if (keys.includes(`${name}@${spec}`)) {
          if (!version) {
            return undefined;
          }
          matches.push(version);
        }
      }
      return matches.length === 1 ? valid(matches[0]) : undefined;
    }
    if (manager === PackageManager.bun) {
      const lock = readLockfile.manifest(path.join(root, 'bun.lock'), (source) => {
        const errors: Array<ParseError> = [];
        const parsed = record(parseJsonc(source, errors, { allowTrailingComma: true }));
        return errors.length ? undefined : parsed;
      });
      if (declaredDependency(record(lock?.workspaces)?.[relative], name) !== spec) {
        return undefined;
      }
      const packages = record(lock?.packages);
      const direct = packages?.[name];
      if (
        !Array.isArray(direct) ||
        typeof direct[0] !== 'string' ||
        !direct[0].startsWith(`${packageName}@`)
      ) {
        return undefined;
      }
      const directVersion = valid(direct[0].slice(packageName.length + 1));
      if (!directVersion) {
        return undefined;
      }
      // Bun can encode multiple nested/isolated package layouts. Only accept a
      // hoisted edge with a unique matching upstream version; otherwise require
      // the original install. A lone unrelated nested entry is not evidence.
      const versions = new Set<string>();
      for (const entry of Object.values(packages ?? {})) {
        if (
          !Array.isArray(entry) ||
          typeof entry[0] !== 'string' ||
          !entry[0].startsWith(`${packageName}@`)
        ) {
          continue;
        }
        const version = valid(entry[0].slice(packageName.length + 1));
        if (version) {
          versions.add(version);
        }
      }
      return versions.size === 1 ? directVersion : undefined;
    }
  } catch {
    // Missing, malformed or unsupported locks are not proof of a version.
  }
  return undefined;
}
