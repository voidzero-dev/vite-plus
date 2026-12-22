import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { JsonObject } from '../../packages/cli/src/utils/json-value.ts';
import { isObjectValue, isJsonObject } from '../../packages/cli/src/utils/json-value.ts';
import {
  CORE_PACKAGE_NAME,
  initialCoreVersion,
  tryDecodeCoreVersion,
} from '../../packages/tools/src/core-version.ts';
import { readJsonObject, requireJsonObject } from '../../scripts/json.ts';
import {
  findLatestStableVersionForMajor,
  findLatestStableVersionInRange,
  getBundledDependencyRanges,
  getLatestNodeVersion,
  getPnpmInstallerIntegrity,
  selectNativeDtsTypeScript,
  updatePnpmInstallerPins,
} from './upgrade-deps-utils.ts';

const ROOT = process.cwd();
const META_DIR = process.env.UPGRADE_DEPS_META_DIR;

type Change = {
  old: string | null;
  new: string;
  tag?: string;
};

type LatestTag = {
  sha: string;
  tag: string;
};

type LatestTagOptions = {
  stableOnly?: boolean;
};

const upstreamNames = ['rolldown', 'vite', 'oxc-node'] as const;
// `preview` marks a Rolldown commit without an npm release. The download-rolldown-binaries
// action then takes the binding from pkg.pr.new. Only nightly builds set it
// (rfcs/rolldown-nightly-builds.md). They also set `canary`, the Vite commits that
// packages/tools/src/merge-vite-canary.ts adds to the pinned Vite source.
type UpstreamVersions = Record<
  (typeof upstreamNames)[number],
  { hash: string; preview?: boolean; canary?: string }
>;

type PnpmWorkspaceVersions = {
  vitest: string;
  tsdown: string;
  lightningcss: string;
  lintStaged: string;
  oxcNodeCli: string;
  oxcNodeCore: string;
  oxfmt: string;
  oxlint: string;
  tsrs: string;
  oxcParser: string;
  varlockCiEnvInfo: string;
  varlockIntegration: string;
  varlock: string;
};

type VarlockVersions = {
  /** The version of `@varlock/vite-integration`. */
  integration: string;
  /** The `varlock` range that the integration accepts as its peer. */
  range: string;
  /** The newest stable `varlock` in that range. */
  varlock: string;
};

type PnpmWorkspaceEntry = {
  name: string;
  pattern: RegExp;
  replacement: string;
  newVersion: string | undefined;
};

const STABLE_SEMVER_TAG_RE = /^v?\d+\.\d+\.\d+$/;
// Vitest major upgrades can change the bundled API, export shims, and CLI
// behavior. Advance this only after Vite+ has adapted to the new major.
const SUPPORTED_VITEST_MAJOR = 5;
// Review compatibility before advancing the shared development, CI, and installation pin.
const SUPPORTED_NODE_MAJOR = 24;
// Installer pnpm is independent of package.json's development package manager.
// Review install behavior and lockfile compatibility before advancing this major.
const SUPPORTED_PNPM_INSTALLER_MAJOR = 10;

const isFullSha = (s: string): boolean => /^[0-9a-f]{40}$/.test(s);

const changes = new Map<string, Change>();

function recordChange(
  name: string,
  oldValue: string | null | undefined,
  newValue: string,
  tag?: string,
) {
  const entry: Change = { old: oldValue ?? null, new: newValue };
  if (tag) {
    entry.tag = tag;
  }
  changes.set(name, entry);
  if (oldValue !== newValue) {
    console.log(`  ${name}: ${oldValue ?? '(unset)'} -> ${newValue}`);
  } else {
    console.log(`  ${name}: ${newValue} (unchanged)`);
  }
}

// ============ GitHub API ============
function fetchGitHubRepo(owner: string, repo: string, endpoint: string): Promise<Response> {
  return fetch(`https://api.github.com/repos/${owner}/${repo}/${endpoint}`, {
    headers: {
      Authorization: `token ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github.v3+json',
    },
  });
}

async function getLatestTag(
  owner: string,
  repo: string,
  options: LatestTagOptions = {},
): Promise<LatestTag> {
  const perPage = options.stableOnly ? 100 : 1;
  const res = await fetchGitHubRepo(owner, repo, `tags?per_page=${perPage}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch tags for ${owner}/${repo}: ${res.status} ${res.statusText}`);
  }
  const tags: unknown = await res.json();
  if (!Array.isArray(tags) || !tags.length) {
    throw new Error(`No tags found for ${owner}/${repo}`);
  }
  const entries: Array<unknown> = tags;
  const latest = options.stableOnly
    ? entries.find(
        (tag) =>
          isJsonObject(tag) && typeof tag.name === 'string' && STABLE_SEMVER_TAG_RE.test(tag.name),
      )
    : entries[0];
  if (!latest) {
    throw new Error(`No stable semver tags found for ${owner}/${repo}`);
  }
  if (
    !isJsonObject(latest) ||
    !isObjectValue(latest.commit) ||
    typeof latest.commit.sha !== 'string' ||
    typeof latest.name !== 'string'
  ) {
    throw new Error(`Invalid tag structure for ${owner}/${repo}: missing SHA or name`);
  }
  console.log(`${repo} -> ${latest.name} (${latest.commit.sha.slice(0, 7)})`);
  return { sha: latest.commit.sha, tag: latest.name };
}

// Whether `head` contains every commit of `base`, so moving a pin from `base` to `head`
// drops nothing.
async function containsCommit(
  owner: string,
  repo: string,
  base: string,
  head: string,
): Promise<boolean> {
  if (base === head) {
    return true;
  }
  const res = await fetchGitHubRepo(owner, repo, `compare/${base}...${head}`);
  if (!res.ok) {
    throw new Error(`Failed to compare ${owner}/${repo} ${base}...${head}: ${res.status}`);
  }
  const { status } = requireJsonObject(await res.json(), 'GitHub comparison');
  return status === 'ahead' || status === 'identical';
}

// ============ npm Registry ============
async function fetchNpmVersion(packageName: string, version = 'latest'): Promise<JsonObject> {
  const res = await fetch(`https://registry.npmjs.org/${packageName}/${version}`);
  if (!res.ok) {
    throw new Error(
      `Failed to fetch npm metadata for ${packageName}: ${res.status} ${res.statusText}`,
    );
  }
  return requireJsonObject(await res.json(), packageName);
}

async function getNpmVersion(packageName: string): Promise<string> {
  const data = await fetchNpmVersion(packageName);
  if (typeof data.version !== 'string') {
    throw new Error(`Invalid npm response for ${packageName}: missing version field`);
  }
  return data.version;
}

async function getNpmDistTags(packageName: string): Promise<Record<string, string>> {
  // The full TypeScript packument lists thousands of versions. Read only its tags.
  const res = await fetch(`https://registry.npmjs.org/-/package/${packageName}/dist-tags`);
  if (!res.ok) {
    throw new Error(
      `Failed to fetch npm dist-tags for ${packageName}: ${res.status} ${res.statusText}`,
    );
  }
  const data = requireJsonObject(await res.json(), packageName);
  return Object.fromEntries(
    Object.entries(data).flatMap(([tag, version]) =>
      typeof version === 'string' ? [[tag, version]] : [],
    ),
  );
}

async function fetchNpmVersionList(packageName: string): Promise<Array<string>> {
  const res = await fetch(`https://registry.npmjs.org/${packageName}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
  });
  if (!res.ok) {
    throw new Error(
      `Failed to fetch npm metadata for ${packageName}: ${res.status} ${res.statusText}`,
    );
  }
  const data = requireJsonObject(await res.json(), packageName);
  return Object.keys(isObjectValue(data.versions) ? data.versions : {});
}

async function getLatestNpmVersionForMajor(packageName: string, major: number): Promise<string> {
  const version = findLatestStableVersionForMajor(await fetchNpmVersionList(packageName), major);
  if (!version) {
    throw new Error(`No stable ${major}.x version found for ${packageName}`);
  }
  return version;
}

// vite-plus bundles `@varlock/vite-integration`, which imports the `varlock` of
// the project. The integration states the `varlock` range that it accepts, so
// select the newest stable `varlock` in that range for the tests.
async function getVarlockVersions(): Promise<VarlockVersions> {
  const data = await fetchNpmVersion('@varlock/vite-integration');
  const range = isObjectValue(data.peerDependencies) ? data.peerDependencies.varlock : undefined;
  if (typeof data.version !== 'string' || typeof range !== 'string') {
    throw new Error(
      'Invalid npm response for @varlock/vite-integration: missing version or peerDependencies.varlock',
    );
  }
  const varlock = findLatestStableVersionInRange(await fetchNpmVersionList('varlock'), range);
  if (!varlock) {
    throw new Error(
      `No stable varlock version satisfies ${range}, the peer range of @varlock/vite-integration ${data.version}`,
    );
  }
  return { integration: data.version, range, varlock };
}

async function getLatestPnpmInstaller(): Promise<{ version: string; integrity: string }> {
  const version = await getLatestNpmVersionForMajor('pnpm', SUPPORTED_PNPM_INSTALLER_MAJOR);
  return { version, integrity: await getPnpmInstallerIntegrity(version) };
}

// Read a dependency range from the latest published version of `packageName`,
// e.g. the `lightningcss` range that the bundled `@tsdown/css` depends on.
async function getNpmDependencyRange(
  packageName: string,
  dependencyName: string,
  version?: string,
): Promise<string> {
  const data = await fetchNpmVersion(packageName, version);
  const range = isObjectValue(data.dependencies) ? data.dependencies[dependencyName] : undefined;
  if (typeof range !== 'string') {
    throw new Error(
      `Invalid npm response for ${packageName}: missing dependencies.${dependencyName}`,
    );
  }
  return range;
}

function hasUpstreamHashes(data: JsonObject): data is JsonObject & UpstreamVersions {
  return upstreamNames.every((name) => {
    const upstream = data[name];
    return isObjectValue(upstream) && typeof upstream.hash === 'string';
  });
}

// ============ Update .upstream-versions.json ============
const UPSTREAM_VERSIONS_PATH = path.join(ROOT, 'packages/tools/.upstream-versions.json');

function readUpstreamVersions(): JsonObject & UpstreamVersions {
  const data = readJsonObject(UPSTREAM_VERSIONS_PATH);
  if (!hasUpstreamHashes(data)) {
    throw new Error(`Invalid upstream hashes in ${UPSTREAM_VERSIONS_PATH}`);
  }
  return data;
}

function writeUpstreamVersions(data: UpstreamVersions): void {
  fs.writeFileSync(UPSTREAM_VERSIONS_PATH, JSON.stringify(data, null, 2) + '\n');
  console.log('Updated .upstream-versions.json');
}

async function updateUpstreamVersions(): Promise<void> {
  const data = readUpstreamVersions();

  const oldRolldownHash = data.rolldown.hash;
  const oldViteHash = data.vite.hash;
  const oldOxcNodeHash = data['oxc-node'].hash;
  const [rolldown, vite, oxcNode] = await Promise.all([
    getLatestTag('rolldown', 'rolldown'),
    getLatestTag('vitejs', 'vite', { stableOnly: true }),
    // Vendored into the native binding; `sync-remote` re-applies its patch.
    getLatestTag('oxc-project', 'oxc-node', { stableOnly: true }),
  ]);
  data.rolldown.hash = rolldown.sha;
  delete data.rolldown.preview;
  delete data.vite.canary;
  data.vite.hash = vite.sha;
  recordChange('rolldown', oldRolldownHash, rolldown.sha, rolldown.tag);
  recordChange('vite', oldViteHash, vite.sha, vite.tag);
  // A pin to an unreleased fix on oxc-node's main stays until a release contains it.
  if (await containsCommit('oxc-project', 'oxc-node', oldOxcNodeHash, oxcNode.sha)) {
    data['oxc-node'].hash = oxcNode.sha;
    recordChange('oxc-node', oldOxcNodeHash, oxcNode.sha, oxcNode.tag);
  } else {
    recordChange('oxc-node', oldOxcNodeHash, oldOxcNodeHash);
  }

  writeUpstreamVersions(data);
}

// ============ Update pnpm-workspace.yaml ============
// Entries without a selected version keep their current pin.
function updatePnpmWorkspace(versions: Partial<PnpmWorkspaceVersions>): void {
  const filePath = path.join(ROOT, 'pnpm-workspace.yaml');
  let content = fs.readFileSync(filePath, 'utf8');

  // Official @vitest/* catalog entries (browser + core direct deps) stay pinned
  // to the same exact version as `vitest` itself, otherwise the catalog drifts
  // from VITEST_VERSION.
  const vitestExactVersionPackages = [
    '@vitest/browser',
    '@vitest/browser-playwright',
    '@vitest/browser-preview',
    '@vitest/mocker',
    '@vitest/pretty-format',
    '@vitest/snapshot',
    '@vitest/spy',
    '@vitest/utils',
  ];
  const vitestExactVersionEntries: Array<PnpmWorkspaceEntry> = vitestExactVersionPackages.map(
    (pkg) => ({
      name: pkg,
      pattern: new RegExp(`'${pkg.replaceAll('/', String.raw`\/`)}': ([\\d.]+(?:-[\\w.]+)?)`),
      replacement: `'${pkg}': ${versions.vitest}`,
      newVersion: versions.vitest,
    }),
  );
  const entries: Array<PnpmWorkspaceEntry> = [
    {
      name: 'vitest',
      // The `@voidzero-dev/vite-plus-test` wrapper (which used to be aliased
      // here via `vitest-dev: npm:vitest@^…`) has been removed. Vitest is now
      // a plain catalog entry pinned to an exact version (`vitest: x.y.z`),
      // so match that shape directly. The leading newline anchor disambiguates
      // from neighbouring keys like `vitepress-*` and `@vitest/browser`.
      pattern: /\n {2}vitest: ([\d.]+(?:-[\w.]+)?)\n/,
      replacement: `\n  vitest: ${versions.vitest}\n`,
      newVersion: versions.vitest,
    },
    ...vitestExactVersionEntries,
    {
      name: 'tsdown',
      pattern: /tsdown: =([\d.]+(?:-[\w.]+)?)/,
      replacement: `tsdown: =${versions.tsdown}`,
      newVersion: versions.tsdown,
    },
    // `@tsdown/css` and `@tsdown/exe` are bundled into the CLI and published in
    // lockstep with tsdown (they exact-peer-depend on the same tsdown version),
    // so pin both catalog entries to the tsdown version to avoid drift.
    {
      name: '@tsdown/css',
      pattern: /'@tsdown\/css': =([\d.]+(?:-[\w.]+)?)/,
      replacement: `'@tsdown/css': =${versions.tsdown}`,
      newVersion: versions.tsdown,
    },
    {
      name: '@tsdown/exe',
      pattern: /'@tsdown\/exe': =([\d.]+(?:-[\w.]+)?)/,
      replacement: `'@tsdown/exe': =${versions.tsdown}`,
      newVersion: versions.tsdown,
    },
    // `lightningcss` is a dependency of core and of the CLI, which bundles `@tsdown/css`.
    // Track exactly what `@tsdown/css` requires (already an `^x.y.z` range) so a
    // tsdown upgrade that bumps lightningcss is mirrored here.
    {
      name: 'lightningcss',
      // Match any range value (not just `^x.y.z`) so the pattern can re-match
      // whatever `@tsdown/css` declares (`~`, `>=`, compound ranges) on the next run.
      pattern: /\n {2}lightningcss: ([^\n]+)\n/,
      replacement: `\n  lightningcss: ${versions.lightningcss}\n`,
      newVersion: versions.lightningcss,
    },
    {
      name: 'lint-staged',
      pattern: /\n {2}lint-staged: \^([\d.]+(?:-[\w.]+)?)\n/,
      replacement: `\n  lint-staged: ^${versions.lintStaged}\n`,
      newVersion: versions.lintStaged,
    },
    {
      name: '@oxc-node/cli',
      pattern: /'@oxc-node\/cli': \^([\d.]+(?:-[\w.]+)?)/,
      replacement: `'@oxc-node/cli': ^${versions.oxcNodeCli}`,
      newVersion: versions.oxcNodeCli,
    },
    {
      name: '@oxc-node/core',
      pattern: /'@oxc-node\/core': \^([\d.]+(?:-[\w.]+)?)/,
      replacement: `'@oxc-node/core': ^${versions.oxcNodeCore}`,
      newVersion: versions.oxcNodeCore,
    },
    {
      name: 'oxfmt',
      pattern: /oxfmt: =([\d.]+(?:-[\w.]+)?)/,
      replacement: `oxfmt: =${versions.oxfmt}`,
      newVersion: versions.oxfmt,
    },
    {
      name: 'oxlint',
      pattern: /oxlint: =([\d.]+(?:-[\w.]+)?)\n/,
      replacement: `oxlint: =${versions.oxlint}\n`,
      newVersion: versions.oxlint,
    },
    {
      // Oxc versions this package in the same release group as oxlint.
      // See https://github.com/oxc-project/oxc/blob/main/oxc_release.toml
      name: '@oxlint/plugins',
      pattern: /'@oxlint\/plugins': =([\d.]+(?:-[\w.]+)?)/,
      replacement: `'@oxlint/plugins': =${versions.oxlint}`,
      newVersion: versions.oxlint,
    },
    {
      name: 'tsrs',
      pattern: /tsrs: =([\d.]+(?:-[\w.-]+)?)/,
      replacement: `tsrs: =${versions.tsrs}`,
      newVersion: versions.tsrs,
    },
    {
      name: 'oxc-parser',
      pattern: /oxc-parser: =([\d.]+(?:-[\w.]+)?)/,
      replacement: `oxc-parser: =${versions.oxcParser}`,
      newVersion: versions.oxcParser,
    },
    {
      name: '@varlock/ci-env-info',
      pattern: /'@varlock\/ci-env-info': ([\d.]+(?:-[\w.]+)?)/,
      replacement: `'@varlock/ci-env-info': ${versions.varlockCiEnvInfo}`,
      newVersion: versions.varlockCiEnvInfo,
    },
    {
      name: '@varlock/vite-integration',
      pattern: /'@varlock\/vite-integration': ([\d.]+(?:-[\w.]+)?)/,
      replacement: `'@varlock/vite-integration': ${versions.varlockIntegration}`,
      newVersion: versions.varlockIntegration,
    },
    {
      name: 'varlock',
      pattern: /\n {2}varlock: ([\d.]+(?:-[\w.]+)?)\n/,
      replacement: `\n  varlock: ${versions.varlock}\n`,
      newVersion: versions.varlock,
    },
  ];

  for (const { name, pattern, replacement, newVersion } of entries) {
    if (newVersion === undefined) {
      continue;
    }
    let oldVersion: string | undefined;
    content = content.replace(pattern, (_match: string, captured: string) => {
      oldVersion = captured;
      return replacement;
    });
    if (oldVersion === undefined) {
      throw new Error(
        `Failed to match ${name} in pnpm-workspace.yaml — the pattern ${pattern} is stale, ` +
          `please update it in .github/scripts/upgrade-deps.ts`,
      );
    }
    recordChange(name, oldVersion, newVersion);
  }

  fs.writeFileSync(filePath, content);
  console.log('Updated pnpm-workspace.yaml');
}

// ============ Update the varlock peer range ============
const VARLOCK_PIN = /"varlock": "(\d+\.\d+\.\d+)"/;

/** The manifests of the snapshot fixtures that install the real `varlock` package. */
function varlockFixtureManifests(): Array<string> {
  const pattern = 'crates/vp_cli_snapshots/tests/cli_snapshots/fixtures/dotenv_*/**/package.json';
  const manifests = fs
    .globSync(pattern, { cwd: ROOT })
    .filter((file) => VARLOCK_PIN.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  if (manifests.length === 0) {
    throw new Error(`No package.json in ${pattern} pins a varlock version`);
  }
  return manifests;
}

/** Replace each match of `pattern` in `file`, and return the first captured old value. */
function replaceInFile(file: string, pattern: RegExp, replacement: string): string {
  const filePath = path.join(ROOT, file);
  let oldValue: string | undefined;
  const updated = fs
    .readFileSync(filePath, 'utf8')
    .replace(pattern, (_match: string, captured: string) => {
      oldValue ??= captured;
      return replacement;
    });
  if (oldValue === undefined) {
    throw new Error(
      `Failed to match ${pattern} in ${file}: the pattern is stale, please update it in .github/scripts/upgrade-deps.ts`,
    );
  }
  fs.writeFileSync(filePath, updated);
  return oldValue;
}

// The `varlock` peer range of vite-plus is the peer range of the bundled
// integration. `vp dotenv init` adds varlock at this range, the guide names
// the command, and the fixtures install the version that the catalog pins.
function updateVarlockPeerRange({ range, varlock }: VarlockVersions): void {
  const manifestPath = path.join(ROOT, 'packages/cli/package.json');
  const manifest = readJsonObject(manifestPath);
  const peers = manifest.peerDependencies;
  if (!isObjectValue(peers) || typeof peers.varlock !== 'string') {
    throw new Error(`Missing peerDependencies.varlock in ${manifestPath}`);
  }
  recordChange('varlock (peer range)', peers.varlock, range);
  peers.varlock = range;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  replaceInFile('docs/guide/dotenv.md', /vp add varlock@([^\s`]+)/g, `vp add varlock@${range}`);
  for (const file of varlockFixtureManifests()) {
    replaceInFile(file, VARLOCK_PIN, `"varlock": "${varlock}"`);
  }
  console.log('Updated the varlock peer range, the guide, and the fixtures');
}

// `pnpm tool sync-remote` copies these pins from the Rolldown catalog, so the
// upgrade script records the results instead of selecting versions.
const ROLLDOWN_OXC_PACKAGES = ['@oxc-project/runtime', '@oxc-project/types'];

function readCatalogExactVersion(name: string): string {
  const filePath = path.join(ROOT, 'pnpm-workspace.yaml');
  const match = new RegExp(`'${name}': '?=([\\d.]+(?:-[\\w.]+)?)`).exec(
    fs.readFileSync(filePath, 'utf8'),
  );
  if (!match) {
    throw new Error(`Failed to match ${name} in ${filePath}`);
  }
  return match[1];
}

// ============ Update version constants ============
// Updates a version in the TypeScript source-of-truth (`packages/cli/src/utils/constants.ts`).
// VITEST_VERSION follows the `vitest:` catalog entry in pnpm-workspace.yaml. The
// constant is consumed by both `packages/cli` and `ecosystem-ci/patch-project.ts`
// (which re-imports it), so daily upstream bumps must update it here too.
function updateCliVersionConstant(name: string, version: string, changeName: string): void {
  const filePath = path.join(ROOT, 'packages/cli/src/utils/constants.ts');
  const content = fs.readFileSync(filePath, 'utf8');
  const pattern = new RegExp(`export const ${name} = '([\\d.]+(?:-[\\w.]+)?)';`);
  let oldVersion: string | undefined;
  const updated = content.replace(pattern, (_match: string, captured: string) => {
    oldVersion = captured;
    return `export const ${name} = '${version}';`;
  });
  if (oldVersion === undefined) {
    throw new Error(
      `Failed to match ${name} in ${filePath} — the pattern ${pattern} is stale, ` +
        `please update it in .github/scripts/upgrade-deps.ts`,
    );
  }
  fs.writeFileSync(filePath, updated);
  recordChange(changeName, oldVersion, version);
  console.log('Updated packages/cli/src/utils/constants.ts');
}

// Update the shared Node.js pin for development, CI, and installation.
function updateNodeVersionFile(nodeVersion: string): void {
  const filePath = path.join(ROOT, '.node-version');
  const oldVersion = fs.readFileSync(filePath, 'utf8').trim();
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(oldVersion)) {
    throw new Error(`Expected an exact stable Node.js version in ${filePath}`);
  }
  fs.writeFileSync(filePath, `${nodeVersion}\n`);
  recordChange('Node.js', oldVersion, nodeVersion);
}

// ============ Write metadata files for PR description ============
const formatVersion = (v: Change): string => {
  if (v.tag) {
    return `${v.tag} (${v.new.slice(0, 7)})`;
  }
  if (isFullSha(v.new)) {
    return v.new.slice(0, 7);
  }
  return v.new;
};
const formatOld = (v: Change): string => {
  if (!v.old) {
    return '(unset)';
  }
  if (isFullSha(v.old)) {
    return v.old.slice(0, 7);
  }
  return v.old;
};

function versionTable(changed: ReadonlyArray<[string, Change]>): Array<string> {
  return [
    '| Package | From | To |',
    '| --- | --- | --- |',
    ...changed.map(
      ([name, v]) => `| \`${name}\` | \`${formatOld(v)}\` | \`${formatVersion(v)}\` |`,
    ),
  ];
}

function writeMetaFiles(): void {
  if (!META_DIR) {
    return;
  }

  fs.mkdirSync(META_DIR, { recursive: true });

  const versionsObj = Object.fromEntries(changes);
  fs.writeFileSync(
    path.join(META_DIR, 'versions.json'),
    JSON.stringify(versionsObj, null, 2) + '\n',
  );

  // Keep the integrity in versions.json, but report the installer as one dependency.
  const dependencies = [...changes.entries()].filter(
    ([name]) => name !== 'pnpm installer integrity',
  );
  const changed = dependencies.filter(([, v]) => v.old !== v.new);
  const unchanged = dependencies.filter(([, v]) => v.old === v.new);

  const commitLines = ['feat(deps): upgrade upstream dependencies', ''];
  if (changed.length) {
    for (const [name, v] of changed) {
      commitLines.push(`- ${name}: ${formatOld(v)} -> ${formatVersion(v)}`);
    }
  } else {
    commitLines.push('- no version changes detected');
  }
  commitLines.push('');
  fs.writeFileSync(path.join(META_DIR, 'commit-message.txt'), commitLines.join('\n'));

  const bodyLines = ['## Summary', ''];
  if (changed.length) {
    bodyLines.push('Automated daily upgrade of upstream dependencies.');
  } else {
    bodyLines.push('Automated daily upgrade run — no upstream version changes detected.');
  }
  bodyLines.push('', '## Dependency updates', '');
  if (changed.length) {
    bodyLines.push(...versionTable(changed));
  } else {
    bodyLines.push('_No version changes._');
  }
  if (unchanged.length) {
    bodyLines.push('', '<details><summary>Unchanged dependencies</summary>', '');
    for (const [name, v] of unchanged) {
      bodyLines.push(`- \`${name}\`: \`${formatVersion(v)}\``);
    }
    bodyLines.push('', '</details>');
  }
  bodyLines.push('', '## Code changes', '', '_No additional code changes recorded._', '');
  fs.writeFileSync(path.join(META_DIR, 'pr-body.md'), bodyLines.join('\n'));

  console.log(`Wrote metadata files to ${META_DIR}`);
}

// Run after installation so Yuku follows the plugin actually bundled with
// tsdown, including transitive updates made by pnpm dedupe.
function syncBundledDependencies(): void {
  if (META_DIR) {
    const versionsPath = path.join(META_DIR, 'versions.json');
    const previous = readJsonObject(versionsPath);
    for (const [name, change] of Object.entries(previous)) {
      if (
        !isObjectValue(change) ||
        (change.old !== null && typeof change.old !== 'string') ||
        typeof change.new !== 'string' ||
        (change.tag !== undefined && typeof change.tag !== 'string')
      ) {
        throw new Error(`Invalid version change for ${name} in ${versionsPath}`);
      }
      changes.set(name, { old: change.old, new: change.new, tag: change.tag });
    }
  }

  for (const name of ROLLDOWN_OXC_PACKAGES) {
    const version = readCatalogExactVersion(name);
    recordChange(name, changes.get(name)?.old ?? version, version);
  }

  const ranges = getBundledDependencyRanges(ROOT);
  const manifests = (['cli', 'core'] as const).map((name) => {
    const filePath = path.join(ROOT, 'packages', name, 'package.json');
    return { name, filePath, pkg: readJsonObject(filePath) };
  });
  for (const { name, field, range, packages } of ranges) {
    for (const { filePath, pkg } of manifests.filter((entry) => packages.includes(entry.name))) {
      const dependencies = pkg[field];
      if (!isObjectValue(dependencies) || typeof dependencies[name] !== 'string') {
        throw new Error(`Missing ${field}.${name} in ${filePath}`);
      }
      // Preserve the original version if synchronization runs again after fixups.
      recordChange(name, changes.get(name)?.old ?? dependencies[name], range);
      dependencies[name] = range;
    }
  }
  for (const { name, filePath, pkg } of manifests) {
    if (name === 'core') {
      syncCoreVersion(pkg);
    }
    fs.writeFileSync(filePath, JSON.stringify(pkg, null, 2) + '\n');
  }
  writeMetaFiles();
}

// The core version encodes the bundled Vite version (rfcs/core-version-alignment.md).
// When the bundled Vite changes, restart the release counter at 0. The release
// workflow selects the next unpublished counter.
function syncCoreVersion(pkg: JsonObject) {
  const vitePath = path.join(ROOT, 'vite/packages/vite/package.json');
  const viteVersion = readJsonObject(vitePath).version;
  if (typeof viteVersion !== 'string' || !viteVersion.trim()) {
    throw new Error(`Missing version in ${vitePath}`);
  }
  if (!isObjectValue(pkg.bundledVersions)) {
    pkg.bundledVersions = {};
  }
  pkg.bundledVersions.vite = viteVersion;
  const current = typeof pkg.version === 'string' ? pkg.version : undefined;
  const next = initialCoreVersion(viteVersion);
  if (
    current === next ||
    (current !== undefined && tryDecodeCoreVersion(current)?.vite === viteVersion)
  ) {
    return;
  }
  recordChange(CORE_PACKAGE_NAME, changes.get(CORE_PACKAGE_NAME)?.old ?? current, next);
  pkg.version = next;
}

async function upgradeDependencies(): Promise<void> {
  console.log('Fetching latest versions…');

  const [
    nodeVersion,
    pnpmInstaller,
    vitestVersion,
    tsdownVersion,
    lightningcssVersion,
    lintStagedVersion,
    oxcNodeCliVersion,
    oxcNodeCoreVersion,
    oxfmtVersion,
    oxlintVersion,
    tsrsVersion,
    oxcParserVersion,
    typescriptDistTags,
    varlockCiEnvInfoVersion,
    varlockVersions,
  ] = await Promise.all([
    getLatestNodeVersion(SUPPORTED_NODE_MAJOR),
    getLatestPnpmInstaller(),
    getLatestNpmVersionForMajor('vitest', SUPPORTED_VITEST_MAJOR),
    getNpmVersion('tsdown'),
    // Mirror exactly what the bundled @tsdown/css depends on.
    getNpmDependencyRange('@tsdown/css', 'lightningcss'),
    getNpmVersion('lint-staged'),
    getNpmVersion('@oxc-node/cli'),
    getNpmVersion('@oxc-node/core'),
    getNpmVersion('oxfmt'),
    getNpmVersion('oxlint'),
    getNpmVersion('tsrs'),
    getNpmVersion('oxc-parser'),
    getNpmDistTags('typescript'),
    getNpmVersion('@varlock/ci-env-info'),
    getVarlockVersions(),
  ]);

  console.log(`Node.js: ${nodeVersion}`);
  console.log(`pnpm (installer): ${pnpmInstaller.version}`);
  console.log(`vitest: ${vitestVersion}`);
  console.log(`tsdown: ${tsdownVersion}`);
  console.log(`lightningcss (from @tsdown/css): ${lightningcssVersion}`);
  console.log(`lint-staged: ${lintStagedVersion}`);
  console.log(`@oxc-node/cli: ${oxcNodeCliVersion}`);
  console.log(`@oxc-node/core: ${oxcNodeCoreVersion}`);
  console.log(`oxfmt: ${oxfmtVersion}`);
  console.log(`oxlint: ${oxlintVersion}`);
  console.log(`@oxlint/plugins (from oxlint): ${oxlintVersion}`);
  console.log(`tsrs: ${tsrsVersion}`);
  console.log(`oxc-parser: ${oxcParserVersion}`);
  console.log(`@varlock/ci-env-info: ${varlockCiEnvInfoVersion}`);
  console.log(`@varlock/vite-integration: ${varlockVersions.integration}`);
  console.log(`varlock (from @varlock/vite-integration): ${varlockVersions.varlock}`);

  const { oldVersion, oldIntegrity } = updatePnpmInstallerPins(
    ROOT,
    pnpmInstaller.version,
    pnpmInstaller.integrity,
  );
  recordChange('pnpm (installer)', oldVersion, pnpmInstaller.version);
  recordChange('pnpm installer integrity', oldIntegrity, pnpmInstaller.integrity);
  await updateUpstreamVersions();
  updatePnpmWorkspace({
    vitest: vitestVersion,
    tsdown: tsdownVersion,
    lightningcss: lightningcssVersion,
    lintStaged: lintStagedVersion,
    oxcNodeCli: oxcNodeCliVersion,
    oxcNodeCore: oxcNodeCoreVersion,
    oxfmt: oxfmtVersion,
    oxlint: oxlintVersion,
    tsrs: tsrsVersion,
    oxcParser: oxcParserVersion,
    varlockCiEnvInfo: varlockCiEnvInfoVersion,
    varlockIntegration: varlockVersions.integration,
    varlock: varlockVersions.varlock,
  });
  updateVarlockPeerRange(varlockVersions);
  updateCliVersionConstant('VITEST_VERSION', vitestVersion, 'VITEST_VERSION constant');
  updateNodeVersionFile(nodeVersion);
  installAndSync(typescriptDistTags);

  console.log('Done!');
}

// The migration target for TypeScript moves only when the caller passes its dist-tags.
function installAndSync(typescriptDistTags?: Readonly<Record<string, string>>): void {
  // Keep the old versions in the metadata until sync-remote selects the new ones.
  for (const name of ROLLDOWN_OXC_PACKAGES) {
    const version = readCatalogExactVersion(name);
    recordChange(name, version, version);
  }
  // Keep the selected versions available if installation or upstream sync fails.
  writeMetaFiles();

  for (const args of [['install', '--no-frozen-lockfile'], ['tool', 'sync-remote'], ['dedupe']]) {
    execFileSync('pnpm', args, { cwd: ROOT, stdio: 'inherit' });
  }
  // sync-remote installs the merged workspace. Dedupe can select a newer dts
  // plugin, so sync its external dependencies only after both operations finish.
  syncBundledDependencies();
  if (typescriptDistTags) {
    // The migration target must satisfy the TypeScript peer range of the bundled plugin.
    updateCliVersionConstant(
      'NATIVE_DTS_TYPESCRIPT_VERSION',
      selectNativeDtsTypeScript(ROOT, typescriptDistTags),
      'typescript (native-preview migration)',
    );
  }
  writeMetaFiles();
  execFileSync('pnpm', ['install', '--no-frozen-lockfile'], { cwd: ROOT, stdio: 'inherit' });
}

// ============ Rolldown nightly ============
// Pins unreleased Rolldown and Vite commits for .github/workflows/rolldown-nightly.yml. Only
// the packages that must move with them change, so a failure points at one of the inputs.
// Every other dependency keeps its version from main, but sync-remote replaces the range of
// each catalog entry that Rolldown or Vite also declare.
type NightlyPins = {
  rolldown: string;
  vite: string;
  // Range of rolldown-canary commits to add to the Vite commit.
  viteCanary?: string;
  // The workflow selects both, so that a later run can build the same versions again.
  oxcNode: string;
  tsdown: string;
};

async function pinUpstreamCommits(pins: NightlyPins): Promise<void> {
  const lightningcssVersion = await getNpmDependencyRange(
    '@tsdown/css',
    'lightningcss',
    pins.tsdown,
  );

  const data = readUpstreamVersions();
  recordChange('rolldown', data.rolldown.hash, pins.rolldown);
  recordChange('vite', data.vite.hash, pins.vite);
  recordChange('oxc-node', data['oxc-node'].hash, pins.oxcNode);
  data.rolldown.hash = pins.rolldown;
  data.rolldown.preview = true;
  data.vite.hash = pins.vite;
  data.vite.canary = pins.viteCanary;
  data['oxc-node'].hash = pins.oxcNode;
  writeUpstreamVersions(data);
  updatePnpmWorkspace({ tsdown: pins.tsdown, lightningcss: lightningcssVersion });

  const catalog = readCatalog();
  installAndSync();
  // sync-remote takes these ranges from Rolldown and Vite, for example the TypeScript range
  // of Vite. One of them can be the cause of a failure, so the table lists each one.
  for (const [name, range] of readCatalog()) {
    if (!changes.has(name) && catalog.get(name) !== range) {
      recordChange(name, catalog.get(name), range);
    }
  }
  writeNightlyPullRequestBody(pins.rolldown, pins.vite, pins.viteCanary);

  console.log('Done!');
}

function readCatalog(): Map<string, string> {
  const filePath = path.join(ROOT, 'pnpm-workspace.yaml');
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  const catalog = new Map<string, string>();
  for (const line of lines.slice(lines.indexOf('catalog:') + 1)) {
    if (/^\S/.test(line)) {
      break;
    }
    const entry = /^ {2}(['"]?)([^'"\s#:]+)\1: (['"]?)(.+)\3$/.exec(line);
    if (entry) {
      catalog.set(entry[2], entry[4]);
    }
  }
  if (catalog.size === 0) {
    throw new Error(`Failed to read the catalog of ${filePath}`);
  }
  return catalog;
}

// The source of an unreleased commit still has the version of the last release.
function describeCommit(name: string, repo: string, packageDir: string, sha: string): string {
  const { version } = readJsonObject(path.join(ROOT, packageDir, 'package.json'));
  if (typeof version !== 'string') {
    throw new Error(`Missing version in ${packageDir}`);
  }
  return `- ${name} [\`${sha.slice(0, 7)}\`](${repo}/commit/${sha}) ([changes since v${version}](${repo}/compare/v${version}...${sha}))`;
}

function writeNightlyPullRequestBody(
  commit: string,
  viteCommit: string,
  viteCanary: string | undefined,
): void {
  if (!META_DIR) {
    return;
  }
  const changed = [...changes.entries()].filter(([, change]) => change.old !== change.new);
  fs.writeFileSync(
    path.join(META_DIR, 'pr-body.md'),
    [
      'Builds Vite+ against these upstream commits:',
      '',
      describeCommit(
        'Rolldown',
        'https://github.com/rolldown/rolldown',
        'rolldown/packages/rolldown',
        commit,
      ),
      describeCommit('Vite', 'https://github.com/vitejs/vite', 'vite/packages/vite', viteCommit),
      ...(viteCanary
        ? [
            `- The [changes](https://github.com/vitejs/vite/compare/${viteCanary.replace('..', '...')}) that Vite keeps on \`rolldown-canary\` for the next Rolldown`,
          ]
        : []),
      '',
      '**Do not merge.** The Rolldown Nightly workflow replaces the commit on this branch. See [the RFC](https://github.com/voidzero-dev/vite-plus/blob/main/rfcs/rolldown-nightly-builds.md).',
      '',
      ...versionTable(changed),
      '',
    ].join('\n'),
  );
}

function readOption(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : (process.argv[index + 1] ?? '');
}

function readCommitOption(name: string): string | undefined {
  const commit = readOption(name);
  if (commit !== undefined && !isFullSha(commit)) {
    throw new Error(`${name} requires a full commit SHA`);
  }
  return commit;
}

function readNightlyPins(): NightlyPins {
  const rolldown = readCommitOption('--rolldown-commit');
  const vite = readCommitOption('--vite-commit');
  const oxcNode = readCommitOption('--oxc-node-commit');
  const tsdown = readOption('--tsdown-version');
  if (!rolldown || !vite || !oxcNode || tsdown === undefined) {
    throw new Error(
      'A nightly build requires --rolldown-commit, --vite-commit, --oxc-node-commit, and --tsdown-version',
    );
  }
  // `none` lets the workflow pass a value for each option.
  const viteCanary = readOption('--vite-canary');
  if (viteCanary !== undefined && !/^(?:none|[0-9a-f]{40}\.\.[0-9a-f]{40})$/.test(viteCanary)) {
    throw new Error("--vite-canary requires a '<base>..<head>' range of full SHAs, or 'none'");
  }
  if (!/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(tsdown)) {
    throw new Error('--tsdown-version requires an exact version');
  }
  return {
    rolldown,
    vite,
    viteCanary: viteCanary === 'none' ? undefined : viteCanary,
    oxcNode,
    tsdown,
  };
}

if (process.argv.includes('--sync-bundled-deps')) {
  syncBundledDependencies();
} else if (process.argv.includes('--rolldown-commit')) {
  await pinUpstreamCommits(readNightlyPins());
} else {
  await upgradeDependencies();
}
