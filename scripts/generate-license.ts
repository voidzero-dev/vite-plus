import fs from 'node:fs';
import path from 'node:path';

import type { OutputAsset, OutputChunk } from 'rolldown';

import type { JsonObject, JsonValue } from '../packages/cli/src/utils/json-value.ts';
import { isObjectValue } from '../packages/cli/src/utils/json-value.ts';
import { modulePackage } from './bundle-sbom.ts';
import { readJsonObject } from './json.ts';

interface GenerateLicenseFileOptions {
  title: string;
  packageName: string;
  outputPath: string;
  coreLicensePath: string;
  // IDs of the modules in the published files, see `bundledModuleIds`.
  bundledModules: Iterable<string>;
  extraPackages?: Array<PackageReference>;
  excludePackageNames?: Array<string>;
}

interface PackageReference {
  packageDir: string;
  // License files to use when the package directory does not contain all of them.
  licensePaths?: Array<string>;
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

const LICENSE_FILE_RE = /^(?:licen[cs]e|copying)(?:-[\w.-]+)?(?:\.(?:md|txt))?$/i;

// The module IDs of the emitted chunks are the source of truth for bundled code.
// The path comments in the chunks are debug output: Rolldown omits some of them
// and changed their format in 1.2.15.
export function bundledModuleIds(outputs: Array<OutputChunk | OutputAsset>): Array<string> {
  return outputs.flatMap((output) => (output.type === 'chunk' ? output.moduleIds : []));
}

export function generateLicenseFile(options: GenerateLicenseFileOptions) {
  const packageRefs = new Map<string, PackageReference>();
  const excludedPackageNames = new Set(options.excludePackageNames ?? []);

  for (const id of options.bundledModules) {
    const bundledPackage = path.isAbsolute(id) ? modulePackage(id) : undefined;
    if (bundledPackage && !excludedPackageNames.has(bundledPackage.name)) {
      addPackageReference(packageRefs, { packageDir: bundledPackage.dir });
    }
  }
  if (packageRefs.size === 0) {
    throw new Error(`Found no bundled packages for ${options.outputPath}`);
  }

  for (const extraPackage of options.extraPackages ?? []) {
    const packageInfo = readPackageJson(extraPackage.packageDir);
    if (!packageInfo) {
      throw new Error(`Missing bundled package ${extraPackage.packageDir}`);
    }

    const packageName = typeof packageInfo.name === 'string' ? packageInfo.name : undefined;
    if (packageName && excludedPackageNames.has(packageName)) {
      continue;
    }

    addPackageReference(packageRefs, extraPackage);
  }

  // Several versions of a package can be bundled. List it once per license text.
  const dependencies = new Map<string, DependencyInfo>();
  for (const packageRef of packageRefs.values()) {
    const dependency = readDependencyInfo(packageRef);
    if (dependency) {
      dependencies.set(`${dependency.name}\n${dependency.licenseText ?? ''}`, dependency);
    }
  }

  const deps = sortDependencies([...dependencies.values()]);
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

  if (!existing.licensePaths && packageRef.licensePaths) {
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

function readLicenseText({ packageDir, licensePaths }: PackageReference): string | undefined {
  const paths =
    licensePaths ??
    fs
      .readdirSync(packageDir)
      .filter((name) => LICENSE_FILE_RE.test(name))
      .toSorted()
      .map((name) => path.join(packageDir, name));
  return paths.map((file) => fs.readFileSync(file, 'utf8').trim()).join('\n\n') || undefined;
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
