import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { minimatch } from 'minimatch';
import { globSync } from 'tinyglobby';
import { isPrerelease } from 'verkit';
import { isSeq, Scalar, YAMLSeq } from 'yaml';

import { detectWorkspace as detectWorkspaceBinding } from '../../binding/index.js';
import type { DependencyType } from '../types/index.ts';
import type { WorkspaceInfo, WorkspaceInfoOptional, WorkspacePackage } from '../types/index.ts';
import { PackageManager } from '../types/index.ts';
import { isPackageManager } from '../types/package.ts';
import { versionAtLeast } from './catalog.ts';
import { editJsonFile, readJsonFile } from './json.ts';
import { getScopeFromPackageName } from './package.ts';
import { editYamlFile, readYamlFile } from './yaml.ts';

// npm/yarn use an array; Bun catalogs and Yarn classic nohoist use an object with `packages`.
export type NpmWorkspaces =
  | Array<string>
  | {
      packages?: Array<string>;
      catalog?: Record<string, string>;
      catalogs?: Record<string, Record<string, string>>;
    };

export function findPackageJsonFilesFromPatterns(
  patterns: Array<string>,
  cwd: string,
): Array<string> {
  if (patterns.length === 0) {
    return [];
  }
  return globSync(
    patterns.map((pattern) => `${pattern}/package.json`),
    { absolute: true, cwd, ignore: ['**/node_modules/**'], expandDirectories: false },
  );
}

// Detect if we're in a monorepo and get workspace info
export async function detectWorkspace(rootDir: string): Promise<WorkspaceInfoOptional> {
  const bindingResult = await detectWorkspaceBinding(rootDir);
  const result: WorkspaceInfoOptional = {
    rootDir,
    packageManager: undefined,
    packageManagerVersion: 'latest',
    isMonorepo: false,
    monorepoScope: '',
    workspacePatterns: [],
    parentDirs: [],
    packages: [],
  };
  if (isPackageManager(bindingResult.packageManagerName)) {
    result.packageManager = bindingResult.packageManagerName;
  }
  if (bindingResult.packageManagerVersion) {
    result.packageManagerVersion = bindingResult.packageManagerVersion;
    result.packageManagerHash = bindingResult.packageManagerHash;
  }
  if (bindingResult.isMonorepo) {
    result.isMonorepo = bindingResult.isMonorepo;
  }
  if (bindingResult.root) {
    // automatically correct the root directory from cwd
    result.rootDir = bindingResult.root;
  }

  // Extract parent directories from workspace patterns
  if (result.isMonorepo) {
    const pnpmWorkspaceFile = path.join(result.rootDir, 'pnpm-workspace.yaml');
    const packageJsonFile = path.join(result.rootDir, 'package.json');
    if (fs.existsSync(pnpmWorkspaceFile)) {
      const workspaceConfig = readYamlFile(pnpmWorkspaceFile);
      if (
        Array.isArray(workspaceConfig?.packages) &&
        workspaceConfig.packages.every((pattern) => typeof pattern === 'string')
      ) {
        result.workspacePatterns = workspaceConfig.packages;
      }
    } else if (fs.existsSync(packageJsonFile)) {
      // Check for npm/yarn/bun workspace (array or object form)
      const pkg = readJsonFile(packageJsonFile) as { workspaces?: NpmWorkspaces };
      if (Array.isArray(pkg.workspaces)) {
        result.workspacePatterns = pkg.workspaces;
      } else if (pkg.workspaces && Array.isArray(pkg.workspaces.packages)) {
        result.workspacePatterns = pkg.workspaces.packages;
      }
    }

    const dirs = new Set<string>();
    for (const pattern of result.workspacePatterns) {
      // Extract directory from patterns like "apps/*", "packages/*", "foo/bar/*", "website", etc
      if (!pattern.endsWith('*')) {
        continue;
      }
      // Extract the directory name, ignore the wildcard
      const dir = pattern.replace(/\/\*{1,2}$/, '');
      if (dir) {
        dirs.add(dir);
      }
    }
    // eslint-disable-next-line unicorn/no-array-sort -- safe: sorting a fresh Array.from copy
    result.parentDirs = Array.from(dirs).sort();

    // Extract the scope from the package.json
    const pkg = readJsonFile(packageJsonFile) as { name?: string };
    if (pkg.name) {
      result.monorepoScope = getScopeFromPackageName(pkg.name);
    }
    result.packages = discoverWorkspacePackages(result.workspacePatterns, result.rootDir);
  }

  return result;
}

/**
 * Whether the workspace lists member packages. pnpm writes settings such as
 * `allowBuilds` to pnpm-workspace.yaml in a single-package project too, and
 * such a file lists no packages.
 */
export function hasMemberPackages(
  workspace: Pick<WorkspaceInfoOptional, 'isMonorepo' | 'workspacePatterns'>,
): boolean {
  return (
    workspace.isMonorepo &&
    workspace.workspacePatterns.some(
      (pattern) => pattern !== '.' && pattern !== './' && !pattern.startsWith('!'),
    )
  );
}

// Check if a package should run as a Bingo template (https://www.create.bingo/).
// This is an execution hint only: a Bingo template runs through its bin entry
// with `--skip-requests` appended. Whether a package is offered as a template
// is governed by `create.templates` in vite.config.ts, not by this check.
export function isBingoTemplate(pkg: { dependencies?: Record<string, string> }): boolean {
  return !!pkg.dependencies?.bingo;
}

// Discover all workspace packages
export function discoverWorkspacePackages(
  workspacePatterns: Array<string>,
  rootDir: string,
): Array<WorkspacePackage> {
  const packages: Array<WorkspacePackage> = [];

  if (workspacePatterns.length === 0) {
    return packages;
  }

  // Find all package.json files in the workspace
  const packageJsonRelativePaths = globSync(
    workspacePatterns.map((pattern) => `${pattern}/package.json`),
    {
      absolute: false,
      cwd: rootDir,
      ignore: ['**/node_modules/**'],
      expandDirectories: false,
    },
  );
  for (const packageJsonRelativePath of packageJsonRelativePaths) {
    const packageJsonPath = path.join(rootDir, packageJsonRelativePath);
    const pkg = readJsonFile(packageJsonPath) as {
      name?: string;
      description?: string;
      version?: string;
    };
    if (!pkg.name) {
      continue;
    }
    packages.push({
      name: pkg.name,
      // Keep tinyglobby's forward slashes so the path compares cleanly against
      // workspace-pattern-derived values like `parentDirs` on Windows.
      path: path.posix.dirname(packageJsonRelativePath),
      description: pkg.description,
      version: pkg.version,
    });
  }

  return packages;
}

/**
 * Whether Yarn may hand commands to another release through `yarnPath`.
 * Mirrors `may_delegate` in crates/vp_pm_cli/src/yarn_path.rs without running Yarn.
 */
function yarnMayDelegate(rootDir: string): boolean {
  const rcNames = ['.yarnrc.yml', '.yarnrc'];
  for (const [name, value] of Object.entries(process.env)) {
    // Berry matches `YARN_*` names without regard to case.
    const upperName = name.toUpperCase();
    if (upperName === 'YARN_YARN_PATH') {
      return true;
    }
    if (upperName === 'YARN_RC_FILENAME' && value) {
      rcNames.push(value);
    }
  }
  const dirs: Array<string> = [];
  for (let dir = path.resolve(rootDir); ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (path.dirname(dir) === dir) {
      break;
    }
  }
  dirs.push(os.homedir());
  return dirs.some((dir) =>
    rcNames.some((name) => {
      try {
        const content = fs.readFileSync(path.join(dir, name), 'utf8');
        // Classic spells the setting `yarn-path`, Berry spells it `yarnPath`.
        return content.includes('yarnPath') || content.includes('yarn-path');
      } catch {
        return false;
      }
    }),
  );
}

/**
 * Whether the workspace runs Yarn Classic, which rejects the `workspace:` protocol
 * and links a workspace package only when its version satisfies the dependency range.
 */
export function isYarnClassicWorkspace(
  workspaceInfo: Pick<WorkspaceInfo, 'rootDir' | 'packageManager' | 'packageManagerVersion'>,
): boolean {
  return (
    workspaceInfo.packageManager === PackageManager.yarn &&
    !versionAtLeast(workspaceInfo.packageManagerVersion, '2.0.0', []) &&
    // A delegated release may be Yarn Berry, which needs `workspace:` when transparent workspaces are off.
    !yarnMayDelegate(workspaceInfo.rootDir)
  );
}

/**
 * The version spec that links a workspace package. npm and Yarn Classic reject
 * the `workspace:` protocol, but they link a same-named workspace package for `*`.
 */
export function workspaceDependencySpec(
  workspaceInfo: Pick<WorkspaceInfo, 'rootDir' | 'packageManager' | 'packageManagerVersion'>,
  packageVersion: string | undefined,
): string {
  if (workspaceInfo.packageManager === PackageManager.npm) {
    return '*';
  }
  if (isYarnClassicWorkspace(workspaceInfo)) {
    // Yarn Classic's `*` excludes prereleases and would resolve a same-named registry package.
    return packageVersion && isPrerelease(packageVersion) ? packageVersion : '*';
  }
  return 'workspace:*';
}

// Update package.json with workspace dependencies
export function updatePackageJsonWithDeps(
  workspaceInfo: Pick<
    WorkspaceInfo,
    'rootDir' | 'packageManager' | 'packageManagerVersion' | 'packages'
  >,
  projectDir: string,
  dependencies: Array<string>,
  dependencyType: DependencyType,
) {
  const packageJsonPath = path.join(workspaceInfo.rootDir, projectDir, 'package.json');
  editJsonFile<{ [key in DependencyType]?: Record<string, string> }>(packageJsonPath, (pkg) => {
    if (!pkg[dependencyType]) {
      pkg[dependencyType] = {};
    }
    for (const dep of dependencies) {
      pkg[dependencyType][dep] = workspaceDependencySpec(
        workspaceInfo,
        workspaceInfo.packages.find((workspacePackage) => workspacePackage.name === dep)?.version,
      );
    }
    return pkg;
  });
}

function getWorkspacePatternToAdd(
  projectPath: string,
  { packageManager, workspacePatterns }: WorkspaceInfo,
): string | undefined {
  const parentDir = path.dirname(projectPath);
  let patternToAdd = parentDir === '.' ? projectPath : `${parentDir}/*`;

  // Strip ./ (or / for npm) while preserving the negation marker.
  const prefix = packageManager === PackageManager.npm ? /^(!?)\.?\/+/ : /^(!?)\.\//;
  const packageJsonPath = `${projectPath}/package.json`;
  const isPnpm = packageManager === PackageManager.pnpm;
  for (const rawPattern of workspacePatterns) {
    const pattern = rawPattern.replace(prefix, '$1');
    if (!minimatch(packageJsonPath, `${pattern}/package.json`, { flipNegate: true })) {
      continue;
    }

    // pnpm matches manifests. Other managers may need the directory itself.
    if (pattern.startsWith('!') || isPnpm || minimatch(projectPath, pattern)) {
      return undefined;
    }

    // For example, Yarn 4 needs an explicit tools entry for tools/**.
    // Keep checking for later includes or exclusions before adding it.
    patternToAdd = projectPath;
  }
  return patternToAdd;
}

export function updateWorkspaceConfig(projectPath: string, workspaceInfo: WorkspaceInfo): void {
  const pattern = getWorkspacePatternToAdd(projectPath, workspaceInfo);
  if (pattern === undefined) {
    return;
  }

  if (workspaceInfo.packageManager === PackageManager.pnpm) {
    editYamlFile(path.join(workspaceInfo.rootDir, 'pnpm-workspace.yaml'), (doc) => {
      const existing: unknown = doc.getIn(['packages']);
      if (existing && !isSeq(existing)) {
        throw new TypeError('Expected packages to be a YAML sequence');
      }
      const packages = isSeq(existing) ? existing : new YAMLSeq<Scalar<string>>();
      packages.add(new Scalar(pattern));
      doc.setIn(['packages'], packages);
    });
  } else {
    // Update package.json workspaces (array or object form)
    editJsonFile<{ workspaces?: NpmWorkspaces }>(
      path.join(workspaceInfo.rootDir, 'package.json'),
      (pkg) => {
        if (pkg.workspaces && !Array.isArray(pkg.workspaces)) {
          // Preserve object form (e.g., Bun catalogs, Yarn classic nohoist)
          pkg.workspaces.packages = [...(pkg.workspaces.packages || []), pattern];
        } else {
          pkg.workspaces = [...(pkg.workspaces || []), pattern];
        }
        return pkg;
      },
    );
  }
}
