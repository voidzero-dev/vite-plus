import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { findMaxSatisfying, satisfies } from 'verkit';

import { isJsonObject, isObjectValue } from '../../packages/cli/src/utils/json-value.ts';
import { readJsonObject } from '../../scripts/json.ts';

type DependencyField = 'dependencies' | 'optionalDependencies';

// The CLI's direct rolldown-plugin-dts can differ from the copy bundled with tsdown.
function resolveBundledDtsPlugin(root: string): string {
  const cliRequire = createRequire(join(root, 'packages/cli/package.json'));
  const tsdownRequire = createRequire(cliRequire.resolve('tsdown/package.json'));
  return tsdownRequire.resolve('rolldown-plugin-dts/package.json');
}

type BundlingPackage = 'cli' | 'core';

export function getBundledDependencyRanges(root: string): Array<{
  name: string;
  field: DependencyField;
  range: string;
  packages: Array<BundlingPackage>;
}> {
  const pluginPath = resolveBundledDtsPlugin(root);
  const vitePath = join(root, 'vite/packages/vite/package.json');
  // These packages stay external in the builds of `packages`. Follow their
  // bundled consumers rather than independently selecting the latest releases.
  // The bundled `@tsdown/css` shares the postcss of Vite.
  const sources: Array<{
    path: string;
    field: DependencyField;
    name: string;
    packages: Array<BundlingPackage>;
  }> = [
    { path: pluginPath, field: 'dependencies', name: 'yuku', packages: ['cli'] },
    { path: vitePath, field: 'dependencies', name: 'postcss', packages: ['core', 'cli'] },
    { path: vitePath, field: 'optionalDependencies', name: 'fsevents', packages: ['core'] },
    {
      path: vitePath,
      field: 'optionalDependencies',
      name: 'napi-windows-process-start-time',
      packages: ['core'],
    },
  ];
  return sources.map(({ path, field, name, packages }) => {
    const dependencies = readJsonObject(path)[field];
    let range = isObjectValue(dependencies) ? dependencies[name] : undefined;
    if (typeof range !== 'string' || range.trim() === '') {
      throw new Error(`Missing ${field}.${name} in ${path}; review the bundle externals`);
    }
    if (name === 'yuku') {
      // Pin the native compiler to the exact version resolved by the bundled plugin.
      const yukuPath = createRequire(path).resolve('yuku/package.json');
      const { version } = readJsonObject(yukuPath);
      if (typeof version !== 'string' || version.trim() === '') {
        throw new Error(`Missing version in ${yukuPath}; review the bundle externals`);
      }
      range = version;
    }
    return { name, field, range, packages };
  });
}

// Native declaration emit through the `typescript` package starts with TypeScript 7.1.
const NATIVE_DTS_TYPESCRIPT_RANGE = '>=7.1.0-0';
// Prefer the stable release. Daily `next` builds would change the migration
// target on every run.
const TYPESCRIPT_RELEASE_TAGS = [['latest'], ['rc', 'beta']];

/**
 * Selects the TypeScript release that `vp migrate` installs for native declaration
 * emit: the stable release when the bundled rolldown-plugin-dts accepts it,
 * otherwise the newest accepted rc or beta release.
 */
export function selectNativeDtsTypeScript(
  root: string,
  distTags: Readonly<Record<string, string>>,
): string {
  const pluginPath = resolveBundledDtsPlugin(root);
  const peers = readJsonObject(pluginPath).peerDependencies;
  const peerRange = isObjectValue(peers) ? peers.typescript : undefined;
  if (typeof peerRange !== 'string' || peerRange.trim() === '') {
    throw new Error(`Missing peerDependencies.typescript in ${pluginPath}`);
  }
  // Accept prereleases for the minimum only. The plugin's peer range must accept the
  // release under standard semver matching, which npm applies to peer dependencies.
  const options = { includePrerelease: true };
  for (const tags of TYPESCRIPT_RELEASE_TAGS) {
    const releases = tags
      .flatMap((tag) => distTags[tag] ?? [])
      .filter((version) => satisfies(version, NATIVE_DTS_TYPESCRIPT_RANGE, options));
    const version = findMaxSatisfying(releases, peerRange);
    if (version) {
      return version;
    }
  }
  throw new Error(
    `No TypeScript ${TYPESCRIPT_RELEASE_TAGS.flat().join(', ')} release matches both ` +
      `${NATIVE_DTS_TYPESCRIPT_RANGE} and the bundled plugin's range ${peerRange}`,
  );
}

const STABLE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

type ParsedVersion = {
  major: number;
  minor: number;
  patch: number;
  version: string;
};

function parseStableVersion(version: string): ParsedVersion | undefined {
  const match = STABLE_VERSION_RE.exec(version);
  if (!match) {
    return undefined;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    version,
  };
}

function isNewer(candidate: ParsedVersion, current: ParsedVersion): boolean {
  return (
    candidate.minor > current.minor ||
    (candidate.minor === current.minor && candidate.patch > current.patch)
  );
}

export function findLatestStableVersionForMajor(
  versions: Iterable<string>,
  major: number,
): string | undefined {
  let latest: ParsedVersion | undefined;
  for (const version of versions) {
    const parsed = parseStableVersion(version);
    if (parsed?.major === major && (!latest || isNewer(parsed, latest))) {
      latest = parsed;
    }
  }
  return latest?.version;
}

/** The newest stable version in `versions` that satisfies `range`, if any. */
export function findLatestStableVersionInRange(
  versions: Iterable<string>,
  range: string,
): string | undefined {
  const stable = Array.from(versions).filter((version) => STABLE_VERSION_RE.test(version));
  return findMaxSatisfying(stable, range) ?? undefined;
}

export async function getLatestNodeVersion(major: number): Promise<string> {
  // The index gives a UTC date without a time. Wait two days from midnight
  // so even releases published late that day are at least 24 hours old.
  const cutoff = Date.now() - 2 * 24 * 60 * 60 * 1000;
  const response = await fetch('https://nodejs.org/dist/index.json');
  if (!response.ok) {
    throw new Error(`Failed to fetch Node.js releases: ${response.status} ${response.statusText}`);
  }
  const releases: unknown = await response.json();
  if (!Array.isArray(releases)) {
    throw new Error('Invalid Node.js release index: expected an array');
  }
  const versions = releases.flatMap((release: { version?: unknown; date?: unknown } | null) => {
    if (
      typeof release?.version !== 'string' ||
      typeof release.date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(release.date)
    ) {
      return [];
    }
    const releasedAt = Date.parse(release.date);
    if (
      !Number.isFinite(releasedAt) ||
      new Date(releasedAt).toISOString().slice(0, 10) !== release.date ||
      releasedAt > cutoff
    ) {
      return [];
    }
    return [release.version.replace(/^v/, '')];
  });
  const version = findLatestStableVersionForMajor(versions, major);
  if (!version) {
    throw new Error(
      `No stable ${major}.x version found for Node.js with a release date at least 2 days ago`,
    );
  }
  return version;
}

export async function getPnpmInstallerIntegrity(version: string): Promise<string> {
  // Use the official registry regardless of the workspace's npm configuration.
  const response = await fetch(`https://registry.npmjs.org/pnpm/${version}`);
  if (!response.ok) {
    throw new Error(`Failed to fetch pnpm ${version}: ${response.status} ${response.statusText}`);
  }
  const data: unknown = await response.json();
  if (!isJsonObject(data) || data.version !== version) {
    throw new Error(`Invalid npm response for pnpm ${version}: version mismatch`);
  }
  const integrity = isObjectValue(data.dist) ? data.dist.integrity : undefined;
  const match = typeof integrity === 'string' && /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(integrity);
  if (!match) {
    throw new Error(`Invalid npm response for pnpm ${version}: expected SHA-512 dist.integrity`);
  }
  const digest = Buffer.from(match[1], 'base64');
  // Buffer.from tolerates malformed base64, so require a canonical 64-byte digest.
  if (digest.length !== 64 || digest.toString('base64') !== match[1]) {
    throw new Error(`Invalid npm response for pnpm ${version}: malformed SHA-512 dist.integrity`);
  }
  return `sha512.${digest.toString('hex')}`;
}

export function updatePnpmInstallerPins(root: string, version: string, integrity: string) {
  const files = [
    {
      path: 'crates/vp_pm_cli/src/package_manager/bootstrap.rs',
      pattern: /const PINNED_PNPM_VERSION: &str = "([^"]+)";/g,
    },
    {
      path: 'packages/cli/generate-install-lockfile.ts',
      pattern: /export const INSTALL_PNPM_VERSION = '([^']+)';/g,
    },
    {
      path: 'crates/vp_pm_cli/tests/package_manager_pin_verification.rs',
      pattern: /const PINNED_PNPM_VERSION: &str = "([^"]+)";/g,
    },
    {
      path: 'packages/cli/install-legacy.sh',
      pattern: /"packageManager": "pnpm@([^"]+)"/g,
    },
    {
      path: 'packages/cli/install-legacy.ps1',
      pattern: /packageManager = "pnpm@([^"]+)"/g,
    },
  ].map(({ path, pattern }) => {
    const filePath = join(root, path);
    const content = readFileSync(filePath, 'utf8');
    const matches = [...content.matchAll(pattern)];
    if (matches.length !== 1 || !parseStableVersion(matches[0][1])) {
      throw new Error(`Expected exactly one stable pnpm installer version pin in ${path}`);
    }
    return {
      filePath,
      content,
      oldVersion: matches[0][1],
      updated: content.replace(pattern, (match: string, old: string) =>
        match.replace(old, version),
      ),
    };
  });
  const installer = files[0];
  if (files.some((file) => file.oldVersion !== installer.oldVersion)) {
    throw new Error('pnpm installer version pins are out of sync; update all copies together');
  }
  const integrityPattern = /const PINNED_PNPM_INTEGRITY: &str = "(sha512\.[a-f0-9]{128})";/g;
  const integrityMatches = [...installer.content.matchAll(integrityPattern)];
  if (integrityMatches.length !== 1) {
    throw new Error(
      `Expected exactly one SHA-512 pnpm installer integrity pin in ${installer.filePath}`,
    );
  }
  const oldIntegrity = integrityMatches[0][1];
  installer.updated = installer.updated.replaceAll(integrityPattern, (match: string) =>
    match.replace(oldIntegrity, integrity),
  );
  // Validate every copy before writing so a stale pattern cannot leave partial pins.
  for (const file of files) {
    if (file.content !== file.updated) {
      writeFileSync(file.filePath, file.updated);
    }
  }
  return { oldVersion: installer.oldVersion, oldIntegrity };
}
