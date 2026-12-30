import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isValid } from 'verkit';

import type { WorkspaceInfo } from '../types/index.ts';
import { PackageManager } from '../types/index.ts';
import type { RunCommandOptions } from '../utils/command.ts';
import { getLocalVpCommand, runCommandSilently } from '../utils/command.ts';
import { exitCodeFromClose } from '../utils/exit-code.ts';
import { isObjectValue } from '../utils/json-value.ts';
import { readJsonFile, writeJsonFile } from '../utils/json.ts';
import { splitPackageSpecifier } from '../utils/package.ts';
import { getParentDirectories } from '../utils/path.ts';
import { isYarnClassicWorkspace } from '../utils/workspace.ts';
import { isYamlMapping, readYamlFile } from '../utils/yaml.ts';

/** The value of `VP_PACKAGE_MANAGER` that selects the package manager of `workspaceInfo`. */
export function getPackageManagerSpecifier(workspaceInfo: WorkspaceInfo): string {
  // Reuse the version and any integrity hash that `vp create` resolved.
  // The new workspace's registry could resolve a tag differently.
  const { packageManagerHash } = workspaceInfo;
  return (
    workspaceInfo.packageManagerOverride ??
    `${workspaceInfo.packageManager}@${workspaceInfo.packageManagerVersion}${packageManagerHash ? `+${packageManagerHash}` : ''}`
  );
}

/** The command that saves the exact version of `specifier` in `package.json`, and installs nothing. */
function getAddCommand(
  specifier: string,
  workspaceInfo: WorkspaceInfo,
): Pick<RunCommandOptions, 'command' | 'args'> {
  if (isYarnClassicWorkspace(workspaceInfo)) {
    // `vp dlx` runs `npx` for Yarn Classic, which has no lockfile-only mode either.
    return {
      command: 'npm',
      args: ['install', '--save', '--save-exact', '--package-lock-only', specifier],
    };
  }
  return getLocalVpCommand(['add', '--save-prod', '--save-exact', '--lockfile-only', specifier]);
}

function hasFile(directory: string, file: string): boolean {
  return fs.existsSync(path.join(directory, file));
}

/** Copy the `.npmrc` that npm and pnpm read in `cwd`. */
function copyNpmSettings(cwd: string, target: string) {
  const project = getParentDirectories(cwd).find(
    (directory) => hasFile(directory, 'package.json') || hasFile(directory, 'node_modules'),
  );
  const source = path.join(project ?? cwd, '.npmrc');
  if (fs.existsSync(source)) {
    fs.copyFileSync(source, path.join(target, '.npmrc'));
  }
}

/** Copy the `.yarnrc.yml` that `yarn dlx` reads in `cwd`. */
function copyYarnSettings(cwd: string, target: string) {
  // Without a lockfile, Yarn uses a project above the target, for example `/tmp`.
  fs.writeFileSync(path.join(target, 'yarn.lock'), '');
  const directories = getParentDirectories(cwd);
  const project =
    directories.find((directory) => hasFile(directory, 'yarn.lock')) ??
    directories.findLast((directory) => hasFile(directory, 'package.json'));
  if (!project || !hasFile(project, '.yarnrc.yml')) {
    return;
  }
  const settings = readYamlFile(path.join(project, '.yarnrc.yml')) ?? {};
  // Yarn loads these files. The other relative paths, such as a cache, belong to the target.
  const resolve = (file: unknown) =>
    typeof file === 'string' ? path.resolve(project, file) : file;
  settings.yarnPath = resolve(settings.yarnPath);
  if (Array.isArray(settings.plugins)) {
    settings.plugins = settings.plugins.map((plugin: unknown) =>
      isYamlMapping(plugin) ? { ...plugin, path: resolve(plugin.path) } : resolve(plugin),
    );
  }
  writeJsonFile(path.join(target, '.yarnrc.yml'), settings);
}

/**
 * Copy the project settings that `vp dlx` applies in the current directory, such as a
 * registry or a minimum release age.
 */
function copyProjectSettings(workspaceInfo: WorkspaceInfo, target: string) {
  const { packageManager, rootDir } = workspaceInfo;
  const cwd = path.resolve(rootDir);
  if (packageManager === PackageManager.yarn && !isYarnClassicWorkspace(workspaceInfo)) {
    copyYarnSettings(cwd, target);
  } else if (packageManager !== PackageManager.bun) {
    // `bunx` reads no settings of a project.
    copyNpmSettings(cwd, target);
  }
}

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** Exit with the `exit` event, which a signal without a listener does not emit. */
function exitBySignal(signal: (typeof STOP_SIGNALS)[number]) {
  process.exit(exitCodeFromClose(null, signal));
}

/** Create a directory that also Ctrl+C removes, because the settings in it can contain a token. */
function createTemporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-create-'));
  const remove = () => {
    process.off('exit', remove);
    for (const signal of STOP_SIGNALS) {
      process.off(signal, exitBySignal);
    }
    try {
      fs.rmSync(directory, { recursive: true, force: true });
    } catch {
      // On Windows, a package manager that runs after a timeout keeps the empty directory.
    }
  };
  process.on('exit', remove);
  for (const signal of STOP_SIGNALS) {
    process.on(signal, exitBySignal);
  }
  return { directory, remove };
}

/**
 * Ask the package manager which version it selects for a template, such as
 * `create-app` or `create-app@next`. It can differ from the version that the
 * registry reports for the tag, because a release-age policy holds back a new release.
 *
 * Returns a specifier with that version, or `undefined` when the specifier has
 * one already or the package manager selects none.
 */
export async function resolveTemplateRelease(
  template: string,
  workspaceInfo: WorkspaceInfo,
  envs: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const { name, version: tag } = splitPackageSpecifier(template);
  if (isValid(tag)) {
    return undefined;
  }
  let temporary: ReturnType<typeof createTemporaryDirectory> | undefined;
  try {
    temporary = createTemporaryDirectory();
    const { directory } = temporary;
    copyProjectSettings(workspaceInfo, directory);
    const packageJson = path.join(directory, 'package.json');
    writeJsonFile(packageJson, { private: true });
    // `NODE_OPTIONS` can hold an option for the registry such as `--use-system-ca`, but also
    // a module that Node.js finds only from the current directory.
    for (const nodeOptions of new Set([envs.NODE_OPTIONS, undefined])) {
      await runCommandSilently({
        // npm prefers a version for the running Node.js when the specifier has no tag.
        ...getAddCommand(`${name}@${tag || 'latest'}`, workspaceInfo),
        cwd: directory,
        envs: {
          ...envs,
          NODE_OPTIONS: nodeOptions,
          VP_PACKAGE_MANAGER: getPackageManagerSpecifier(workspaceInfo),
          // The template can need another Node.js than the one that runs this command.
          NPM_CONFIG_ENGINE_STRICT: 'false',
          PNPM_CONFIG_ENGINE_STRICT: 'false',
          // pnpm rejects `--lockfile-only` when a setting turns off the lockfile.
          ...(workspaceInfo.packageManager === PackageManager.pnpm && {
            NPM_CONFIG_LOCKFILE: 'true',
            PNPM_CONFIG_LOCKFILE: 'true',
          }),
        },
        timeoutMs: 30_000,
      });
      const { dependencies } = readJsonFile(packageJson);
      const version = isObjectValue(dependencies) ? dependencies[name] : undefined;
      if (typeof version === 'string' && isValid(version)) {
        return `${name}@${version}`;
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    temporary?.remove();
  }
}
