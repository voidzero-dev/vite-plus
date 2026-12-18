import fs from 'node:fs';
import path from 'node:path';

import type { JsonObject, JsonValue } from '../packages/cli/src/utils/json-value.ts';
import { isObjectValue } from '../packages/cli/src/utils/json-value.ts';
import { readJsonObject } from './json.ts';

export interface GenerateLicenseFileOptions {
  title: string;
  packageName: string;
  outputPath: string;
  coreLicensePath: string;
  bundledPaths: Array<string>;
  bundledPackageNames?: Iterable<string>;
  resolveFrom?: Array<string>;
  extraPackages?: Array<PackageReference>;
  excludePackageNames?: Array<string>;
}

export type BundledPackagesCollector = Set<string> | ((packages: Set<string>) => void);

interface OutputBundleEntryLike {
  type: string;
  moduleIds?: ReadonlyArray<string>;
}

interface PackageReference {
  packageDir: string;
  licensePath?: string;
}

interface DependencyInfo {
  name: string;
  license?: string;
  licenseText?: string;
  author?: string;
  contributors: Array<string>;
  maintainers: Array<string>;
  repository?: string;
}

interface FormattedDependencyInfo {
  license?: string;
  names?: string;
  repository?: string;
}

const LICENSE_FILE_NAMES = [
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'LICENCE',
  'LICENCE.md',
  'LICENCE.txt',
  'license',
  'license.md',
  'license.txt',
  'COPYING',
] as const;

const TEXT_FILE_SUFFIXES = [
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.d.ts',
  '.d.mts',
  '.d.cts',
  '.css',
  '.html',
] as const;

// Match both legacy Rolldown/esbuild `//#region <path>` and Rolldown 1.2.15+
// `// <path>` module start comments (including cwd-relative `node_modules/...`
// paths and optional `with { ... }` import-attribute clauses), while ignoring
// ordinary prose comments that merely mention `node_modules`.
const NODE_MODULES_REGION_RE =
  /^\/\/(?:#region[ \t]+| )((?:(?:\.\.?[\\/]|\/|[A-Za-z]:[\\/])[^\r\n]*?[\\/]|[^\s:/\\][^\s:]*?[\\/])?node_modules[\\/][^\s'"`<>()[\]{}]+)(?: with \{[^}\r\n]*\})?[ \t]*$/gm;
const pnpmStoreResolutionCache = new Map<string, Map<string, string | null>>();

export function generateLicenseFile(options: GenerateLicenseFileOptions) {
  const packageRefs = new Map<string, PackageReference>();
  const resolveFrom = options.resolveFrom ?? [process.cwd()];
  const excludedPackageNames = new Set(options.excludePackageNames ?? []);
  const bundledPackageNames = collectBundledPackageNames(options.bundledPaths);

  if (options.bundledPackageNames) {
    for (const packageName of options.bundledPackageNames) {
      bundledPackageNames.add(packageName);
    }
  }

  for (const packageName of bundledPackageNames) {
    if (excludedPackageNames.has(packageName)) {
      continue;
    }

    const packageDir = resolvePackageDir(packageName, resolveFrom);
    if (!packageDir) {
      throw new Error(`Could not resolve bundled package "${packageName}" for license generation`);
    }

    addPackageReference(packageRefs, { packageDir });
  }

  for (const extraPackage of options.extraPackages ?? []) {
    const packageInfo = readPackageJson(extraPackage.packageDir);
    if (!packageInfo) {
      continue;
    }

    const packageName = typeof packageInfo.name === 'string' ? packageInfo.name : undefined;
    if (packageName && excludedPackageNames.has(packageName)) {
      continue;
    }

    addPackageReference(packageRefs, extraPackage);
  }

  const dependencies = Array.from(packageRefs.values())
    .map((packageRef) => readDependencyInfo(packageRef))
    .filter((dependency): dependency is DependencyInfo => dependency !== null);

  const deps = sortDependencies(dependencies);
  const licenses = sortLicenses(
    new Set(
      deps
        .map((dependency) => dependency.license)
        .filter((license): license is string => typeof license === 'string'),
    ),
  );
  const coreLicense = fs.readFileSync(options.coreLicensePath, 'utf8');

  let dependencyLicenseTexts = '';
  for (let i = 0; i < deps.length; i++) {
    const licenseText = deps[i].licenseText;
    const sameDeps = [deps[i]];
    if (licenseText) {
      for (let j = i + 1; j < deps.length; j++) {
        if (licenseText === deps[j].licenseText) {
          sameDeps.push(...deps.splice(j, 1));
          j--;
        }
      }
    }

    let text = `## ${sameDeps.map((dependency) => dependency.name).join(', ')}\n`;
    const depInfos = sameDeps.map((dependency) => getDependencyInformation(dependency));

    if (
      depInfos.length > 1 &&
      depInfos.every(
        (info) => info.license === depInfos[0].license && info.names === depInfos[0].names,
      )
    ) {
      const { license, names } = depInfos[0];
      const repositoryText = depInfos
        .flatMap((info) => (info.repository ? [info.repository] : []))
        .join(', ');

      if (license) {
        text += `License: ${license}\n`;
      }
      if (names) {
        text += `By: ${names}\n`;
      }
      if (repositoryText) {
        text += `Repositories: ${repositoryText}\n`;
      }
    } else {
      for (let j = 0; j < depInfos.length; j++) {
        const { license, names, repository } = depInfos[j];
        if (license) {
          text += `License: ${license}\n`;
        }
        if (names) {
          text += `By: ${names}\n`;
        }
        if (repository) {
          text += `Repository: ${repository}\n`;
        }
        if (j !== depInfos.length - 1) {
          text += '\n';
        }
      }
    }

    if (licenseText) {
      text +=
        '\n' +
        licenseText
          .trim()
          .replaceAll(/\r\n|\r/g, '\n')
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n') +
        '\n';
    }

    if (i !== deps.length - 1) {
      text += '\n---------------------------------------\n\n';
    }

    dependencyLicenseTexts += text;
  }

  const licenseFileContent =
    `# ${options.title}\n` +
    `${options.packageName} is released under the MIT license:\n\n` +
    coreLicense +
    `\n` +
    `# Licenses of bundled dependencies\n` +
    `The published ${options.packageName} artifact additionally contains code with the following licenses:\n` +
    `${licenses.join(', ')}\n\n` +
    `# Bundled dependencies:\n` +
    dependencyLicenseTexts;

  let existingContent: string | undefined;
  try {
    existingContent = fs.readFileSync(options.outputPath, 'utf8');
  } catch {
    // File does not exist yet.
  }

  if (existingContent !== licenseFileContent) {
    fs.writeFileSync(options.outputPath, licenseFileContent);
    const outputFileName = path.basename(options.outputPath);
    console.error(
      `\u001b[33m\n${outputFileName} updated. You should commit the updated file.\n\u001b[0m`,
    );
  }
}

export function collectBundledPackageNamesFromModuleIds(
  moduleIds: Iterable<string>,
  target: Set<string> = new Set(),
): Set<string> {
  for (const moduleId of moduleIds) {
    const packageName = extractPackageName(moduleId);
    if (packageName) {
      target.add(packageName);
    }
  }

  return target;
}

export function createCollectBundledPackagesPlugin(onPackages: BundledPackagesCollector) {
  return {
    name: 'collect-bundled-packages',
    generateBundle(_options: unknown, bundle: Record<string, OutputBundleEntryLike>) {
      const target = typeof onPackages === 'function' ? new Set<string>() : onPackages;

      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk' && output.moduleIds) {
          collectBundledPackageNamesFromModuleIds(output.moduleIds, target);
        }
      }

      if (typeof onPackages === 'function' && target.size > 0) {
        onPackages(target);
      }
    },
  };
}

function collectBundledPackageNames(bundledPaths: Array<string>): Set<string> {
  const packageNames = new Set<string>();

  for (const bundledPath of bundledPaths) {
    if (!fs.existsSync(bundledPath)) {
      continue;
    }

    for (const filePath of walkTextFiles(bundledPath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      for (const match of content.matchAll(NODE_MODULES_REGION_RE)) {
        const packageName = extractPackageName(match[1]);
        if (packageName) {
          packageNames.add(packageName);
        }
      }
    }
  }

  return packageNames;
}

function* walkTextFiles(targetPath: string): Generator<string> {
  const stats = fs.statSync(targetPath);

  if (stats.isFile()) {
    if (isTextFile(targetPath)) {
      yield targetPath;
    }
    return;
  }

  if (!stats.isDirectory()) {
    return;
  }

  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const entryPath = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      yield* walkTextFiles(entryPath);
      continue;
    }

    if (entry.isFile() && isTextFile(entryPath)) {
      yield entryPath;
    }
  }
}

function isTextFile(filePath: string): boolean {
  return TEXT_FILE_SUFFIXES.some((suffix) => filePath.endsWith(suffix));
}

function extractPackageName(regionPath: string): string | undefined {
  if (regionPath.startsWith('\0')) {
    return undefined;
  }

  const queryIndex = regionPath.indexOf('?');
  const cleanPath = queryIndex === -1 ? regionPath : regionPath.slice(0, queryIndex);
  const normalized = cleanPath.replaceAll('\\', '/');

  let afterNodeModules: string;
  const nodeModulesIndex = normalized.lastIndexOf('/node_modules/');
  if (nodeModulesIndex !== -1) {
    afterNodeModules = normalized.slice(nodeModulesIndex + '/node_modules/'.length);
  } else if (normalized.startsWith('node_modules/')) {
    afterNodeModules = normalized.slice('node_modules/'.length);
  } else {
    return undefined;
  }

  if (afterNodeModules.startsWith('@')) {
    const parts = afterNodeModules.split('/');
    if (parts.length < 2 || parts[0].length <= 1 || !parts[1] || parts[1].startsWith('.')) {
      return undefined;
    }
    return `${parts[0]}/${parts[1]}`;
  }

  const packageName = afterNodeModules.split('/')[0];
  if (!packageName || packageName.startsWith('.')) {
    return undefined;
  }
  return packageName;
}

function resolvePackageDir(packageName: string, resolveFrom: Array<string>): string | undefined {
  const seen = new Set<string>();

  for (const startPath of resolveFrom) {
    let currentDir = path.resolve(startPath);
    while (true) {
      if (seen.has(currentDir)) {
        break;
      }
      seen.add(currentDir);

      const packageDir = path.join(currentDir, 'node_modules', packageName);
      const packageJsonPath = path.join(packageDir, 'package.json');
      if (fs.existsSync(packageJsonPath)) {
        return packageDir;
      }

      const pnpmStoreDir = path.join(currentDir, 'node_modules', '.pnpm');
      const pnpmPackageDir = resolvePackageDirInPnpmStore(pnpmStoreDir, packageName);
      if (pnpmPackageDir) {
        return pnpmPackageDir;
      }

      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        break;
      }
      currentDir = parentDir;
    }
  }

  return undefined;
}

function resolvePackageDirInPnpmStore(
  pnpmStoreDir: string,
  packageName: string,
): string | undefined {
  if (!fs.existsSync(pnpmStoreDir)) {
    return undefined;
  }

  let storeCache = pnpmStoreResolutionCache.get(pnpmStoreDir);
  if (!storeCache) {
    storeCache = new Map<string, string | null>();
    pnpmStoreResolutionCache.set(pnpmStoreDir, storeCache);
  }

  const cachedPackageDir = storeCache.get(packageName);
  if (cachedPackageDir !== undefined) {
    return cachedPackageDir ?? undefined;
  }

  for (const entry of fs.readdirSync(pnpmStoreDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }

    const packageDir = path.join(pnpmStoreDir, entry.name, 'node_modules', packageName);
    const packageJsonPath = path.join(packageDir, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      storeCache.set(packageName, packageDir);
      return packageDir;
    }
  }

  storeCache.set(packageName, null);
  return undefined;
}

function addPackageReference(
  packageRefs: Map<string, PackageReference>,
  packageRef: PackageReference,
) {
  const packageJsonPath = path.join(packageRef.packageDir, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return;
  }

  const normalizedDir = fs.realpathSync(packageRef.packageDir);
  const existing = packageRefs.get(normalizedDir);
  if (!existing) {
    packageRefs.set(normalizedDir, packageRef);
    return;
  }

  if (!existing.licensePath && packageRef.licensePath) {
    packageRefs.set(normalizedDir, packageRef);
  }
}

function readDependencyInfo(packageRef: PackageReference): DependencyInfo | null {
  const pkgJson = readPackageJson(packageRef.packageDir);
  if (!pkgJson) {
    return null;
  }

  const name =
    typeof pkgJson.name === 'string' ? pkgJson.name : path.basename(packageRef.packageDir);
  const dependency: DependencyInfo = {
    name,
    license: typeof pkgJson.license === 'string' ? pkgJson.license : undefined,
    contributors: [],
    maintainers: [],
  };

  dependency.author = personName(pkgJson.author);
  for (const field of ['contributors', 'maintainers'] as const) {
    const people = pkgJson[field];
    if (Array.isArray(people)) {
      for (const person of people) {
        const name = personName(person);
        if (name) {
          dependency[field].push(name);
        }
      }
    }
  }
  const repository = pkgJson.repository;
  const url = isObjectValue(repository) ? repository.url : repository;
  if (typeof url === 'string' && url) {
    dependency.repository = normalizeGitUrl(url);
  }

  dependency.licenseText = readLicenseText(packageRef);
  return dependency;
}

function personName(person: JsonValue | undefined): string | undefined {
  const name = isObjectValue(person) ? person.name : person;
  return typeof name === 'string' ? name : undefined;
}

function readPackageJson(packageDir: string): JsonObject | null {
  const packageJsonPath = path.join(packageDir, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    return null;
  }

  try {
    return readJsonObject(packageJsonPath);
  } catch {
    return null;
  }
}

function readLicenseText(packageRef: PackageReference): string | undefined {
  if (packageRef.licensePath && fs.existsSync(packageRef.licensePath)) {
    return fs.readFileSync(packageRef.licensePath, 'utf8');
  }

  for (const licenseFileName of LICENSE_FILE_NAMES) {
    const licensePath = path.join(packageRef.packageDir, licenseFileName);
    if (fs.existsSync(licensePath)) {
      return fs.readFileSync(licensePath, 'utf8');
    }
  }

  return undefined;
}

function sortDependencies(dependencies: Array<DependencyInfo>): Array<DependencyInfo> {
  return dependencies.toSorted((a, b) => a.name.localeCompare(b.name));
}

function sortLicenses(licenses: Set<string>): Array<string> {
  const withParenthesis: Array<string> = [];
  const withoutParenthesis: Array<string> = [];

  for (const license of licenses) {
    if (license.startsWith('(')) {
      withParenthesis.push(license);
    } else {
      withoutParenthesis.push(license);
    }
  }

  withParenthesis.sort();
  withoutParenthesis.sort();

  return [...withoutParenthesis, ...withParenthesis];
}

function getDependencyInformation(dependency: DependencyInfo): FormattedDependencyInfo {
  const info: FormattedDependencyInfo = {};

  if (dependency.license) {
    info.license = dependency.license;
  }

  const names = new Set<string>();
  if (dependency.author) {
    names.add(dependency.author);
  }
  for (const name of dependency.contributors) {
    names.add(name);
  }
  for (const name of dependency.maintainers) {
    names.add(name);
  }

  if (names.size > 0) {
    info.names = Array.from(names).join(', ');
  }

  if (dependency.repository) {
    info.repository = dependency.repository;
  }

  return info;
}

function normalizeGitUrl(url: string): string {
  url = url
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .replace(/(^|\/)[^/]+?@/, '$1')
    .replace(/(\.[^.]+?):/, '$1/')
    .replace(/^git:\/\//, 'https://')
    .replace(/^ssh:\/\//, 'https://');

  if (url.startsWith('github:')) {
    return `https://github.com/${url.slice(7)}`;
  }
  if (url.startsWith('gitlab:')) {
    return `https://gitlab.com/${url.slice(7)}`;
  }
  if (url.startsWith('bitbucket:')) {
    return `https://bitbucket.org/${url.slice(10)}`;
  }
  if (!url.includes(':') && url.split('/').length === 2) {
    return `https://github.com/${url}`;
  }
  return url.includes('://') ? url : `https://${url}`;
}
