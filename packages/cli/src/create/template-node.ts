import path from 'node:path';

import { log } from '@voidzero-dev/vite-plus-prompts';
import { compareReversed, isValid, satisfies, tryParseRange } from 'verkit';

import cliPackage from '../../package.json' with { type: 'json' };
import type { WorkspaceInfo } from '../types/index.ts';
import { PackageManager } from '../types/index.ts';
import type { RunCommandOptions } from '../utils/command.ts';
import { getVpCommand, runCommandSilently } from '../utils/command.ts';
import type { JsonObject, JsonValue } from '../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../utils/json-value.ts';
import { editJsonFile, readJsonFile } from '../utils/json.ts';
import { splitPackageSpecifier } from '../utils/package.ts';
import { isSamePath } from '../utils/path.ts';
import { getSilentSpinner, getSpinner } from '../utils/spinner.ts';
import { accent } from '../utils/terminal.ts';
import { getPathKey } from './command.ts';

/** A Node.js release and its directories on `PATH`. */
interface NodeInstall {
  version: string;
  /** The directory with `node` and the npm of the release. */
  binDir: string;
  /** The directory with only `node`. It is set when a system npm must stay before the one in `binDir`. */
  nodeOnlyDir?: string;
}

/** The Node.js release that runs a template in place of the fallback version. */
export interface TemplateNode extends NodeInstall {
  /** The `engines.node` of the template that selected the release. */
  range: string;
}

/** The Node.js version of a new project that does not use the version that runs `vp create`. */
export interface ProjectNode {
  version: string;
  /** Whether the project declares no version, so that Vite+ uses the fallback version in it. */
  undeclared?: boolean;
}

interface NodeRelease {
  version: string;
  lts: boolean;
  installed: boolean;
}

type FallbackSource = 'default' | 'lts';

function isFallbackSource(source: JsonValue | undefined): source is FallbackSource {
  return source === 'default' || source === 'lts';
}

/**
 * Why the global CLI selected the current Node.js as a fallback: it is the global
 * default, or the latest LTS. A version from the session or a project has no
 * fallback source. It is the choice of the user, so a template must run on it.
 */
export function getFallbackSource(): FallbackSource | undefined {
  const { VP_CLI_BIN, VP_RESOLVE_SOURCE } = process.env;
  return VP_CLI_BIN !== undefined && isFallbackSource(VP_RESOLVE_SOURCE)
    ? VP_RESOLVE_SOURCE
    : undefined;
}

/** The output of a command, or `undefined` when it fails. */
async function readOutput(
  options: Omit<RunCommandOptions, 'envs'> & { envs?: NodeJS.ProcessEnv },
): Promise<string | undefined> {
  try {
    const { exitCode, stdout } = await runCommandSilently({
      ...options,
      // `VP_LOG` writes logs to stdout too, and `NODE_OPTIONS` can load a module that does.
      envs: { ...process.env, ...options.envs, VP_LOG: undefined, NODE_OPTIONS: undefined },
    });
    return exitCode === 0 ? stdout.toString().trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The directories that Vite+ puts on `PATH` for a Node.js install: `binDir` and `nodeOnlyDir`. */
function getNodeDirs(execPath: string): [binDir: string, nodeOnlyDir: string] {
  const binDir = path.dirname(execPath);
  const installDir = process.platform === 'win32' ? binDir : path.dirname(binDir);
  return [binDir, path.join(installDir, 'binary-only')];
}

/** The directories on `PATH` without the Node.js that runs this process. */
function getOtherDirs(envs: NodeJS.ProcessEnv): Array<string> {
  const nodeDirs = getNodeDirs(process.execPath);
  const directories = envs[getPathKey(envs)]?.split(path.delimiter) ?? [];
  return directories.filter((dir) => !nodeDirs.some((nodeDir) => isSamePath(dir, nodeDir)));
}

/**
 * The output of a `vp` command that selects Node.js. After `vp env off node`, `vp` uses the
 * first `node` on `PATH` as the one of the system, so hide the Node.js that runs this process.
 */
async function readVpOutput(
  options: Pick<RunCommandOptions, 'args' | 'cwd' | 'timeoutMs'> & { envs?: NodeJS.ProcessEnv },
): Promise<string | undefined> {
  const PATH = getOtherDirs(process.env).join(path.delimiter);
  return await readOutput({
    ...options,
    ...getVpCommand(options.args),
    envs: { ...options.envs, PATH },
  });
}

/** The JSON output of a `vp env` command. The object is empty after a failure. */
async function readVpEnv(args: Array<string>, cwd: string): Promise<JsonObject> {
  const output = await readVpOutput({
    args: ['env', ...args, '--json'],
    cwd,
    // A slow request for the Node.js index must not block a template that can run without it.
    timeoutMs: 10_000,
  });
  try {
    return output === undefined ? {} : parseJsonObject(output);
  } catch {
    return {};
  }
}

/** The Node.js version that `vp env` selects in `cwd`. The object is empty after a failure. */
async function readCurrentNode(cwd: string): Promise<JsonObject> {
  const { node } = await readVpEnv(['current', 'node'], cwd);
  return isObjectValue(node) ? node : {};
}

async function listNodeReleases(cwd: string): Promise<Array<NodeRelease>> {
  const { node: index } = await readVpEnv(['list-remote', 'node', '--all'], cwd);
  const node = index ?? (await readVpEnv(['list', 'node'], cwd)).node;
  return (Array.isArray(node) ? node : []).filter(isObjectValue).flatMap((release) =>
    typeof release.version === 'string'
      ? {
          version: release.version,
          lts: Boolean(release.lts),
          installed: index === undefined || release.installed === true,
        }
      : [],
  );
}

/** Select what `vp install` selects for a project with this range: installed first, then LTS. */
function findNodeRelease(releases: Array<NodeRelease>, range: string): NodeRelease | undefined {
  return releases
    .filter(
      ({ version }) => satisfies(version, range) && satisfies(version, cliPackage.engines.node),
    )
    .toSorted(
      (a, b) =>
        Number(b.installed) - Number(a.installed) ||
        Number(b.lts) - Number(a.lts) ||
        compareReversed(a.version, b.version),
    )[0];
}

/** Whether a template with this `engines.node` runs on the current Node.js. */
export function matchesCurrentNode(range: string): boolean {
  return (
    !tryParseRange(range) ||
    // npm accepts a pre-release such as a nightly build for `>=24` too.
    satisfies(process.versions.node, range, { includePrerelease: true })
  );
}

/**
 * The Node.js that `vp exec` or `vp env exec` starts, or `undefined` when it does not start on
 * this system. These commands put `nodeOnlyDir` on `PATH` when a system npm must stay first.
 */
async function readNodeInstall(
  options: { args: ['exec'] | ['env', 'exec'] } & Pick<
    Parameters<typeof readVpOutput>[0],
    'cwd' | 'envs'
  >,
): Promise<NodeInstall | undefined> {
  const script = '[process.versions.node, process.execPath, process.env.PATH].join(path.delimiter)';
  const output = await readVpOutput({
    ...options,
    args: [...options.args, 'node', '-p', script],
  });
  const [version, execPath, ...directories] = output?.split(path.delimiter) ?? [];
  if (!version || !execPath) {
    return undefined;
  }
  // `execPath` has no symbolic links, but Vite+ compares the directories on PATH with its home.
  const [binDir, nodeOnlyDir] = getNodeDirs(execPath).map((nodeDir) =>
    directories.find((dir) => isSamePath(dir, nodeDir)),
  );
  return binDir ? { version, binDir, ...(nodeOnlyDir && { nodeOnlyDir }) } : undefined;
}

/**
 * Select a Node.js release for a template whose `engines.node` excludes the
 * current one. Call this only when `getFallbackSource()` returns a source.
 *
 * Returns `undefined` when the current Node.js matches, or when no other
 * release is available.
 */
export async function selectTemplateNode(options: {
  /** Package specifier, such as `create-vite@latest`. */
  template: string;
  range: string;
  cwd: string;
  interactive?: boolean;
  silent?: boolean;
}): Promise<TemplateNode | undefined> {
  const { template, range, cwd, interactive, silent = false } = options;
  if (matchesCurrentNode(range)) {
    return undefined;
  }
  const release = findNodeRelease(await listNodeReleases(cwd), range);
  if (!release) {
    return undefined;
  }

  const { version, installed } = release;
  if (!installed) {
    const { name } = splitPackageSpecifier(template);
    const spinner = silent ? getSilentSpinner() : getSpinner(interactive);
    spinner.start(`Node.js ${version} installing for ${name}...`);
    const command = getVpCommand(['env', 'install', version]);
    const { exitCode, stderr } = await runCommandSilently({ ...command, cwd, envs: process.env });
    if (exitCode !== 0) {
      spinner.stop(`Node.js ${version} is not available`);
      if (!silent) {
        log.warn(stderr.toString().trim());
      }
      return undefined;
    }
    spinner.stop(`Node.js ${version} installed`);
  }

  // `VP_BYPASS` ignores the version.
  const envs = { VP_NODE_VERSION: version, VP_BYPASS: undefined };
  const install = await readNodeInstall({ args: ['env', 'exec'], cwd, envs });
  if (install?.version === version) {
    return { ...install, range };
  }
  if (!silent) {
    log.warn(`Node.js ${version} does not start on this system`);
  }
  return undefined;
}

/** Tell the user why a template runs on `node`. */
export function logTemplateNode({ version, range }: TemplateNode, template: string) {
  const { name } = splitPackageSpecifier(template);
  const globalDefault =
    getFallbackSource() === 'default'
      ? `\nYour Vite+ global default stays ${accent(process.versions.node)}`
      : '';
  log.info(
    `Using Node.js ${accent(version)} because ${name} requires ${accent(range)}${globalDefault}`,
  );
}

/** Put `node` on the `PATH` of `envs` in place of the Node.js that runs this process. */
function replaceNodeOnPath({ binDir, nodeOnlyDir }: NodeInstall, envs: NodeJS.ProcessEnv) {
  const others = getOtherDirs(envs);
  const directories = nodeOnlyDir ? [nodeOnlyDir, ...others, binDir] : [binDir, ...others];
  envs[getPathKey(envs)] = directories.join(path.delimiter);
}

/** Make child processes with `envs` use `node`, like `vp env exec --node`. */
export function applyTemplateNode(node: TemplateNode, envs: NodeJS.ProcessEnv) {
  replaceNodeOnPath(node, envs);
  envs.VP_NODE_VERSION = node.version;
}

/**
 * Keep `node` for the commands that set up the new project when they would use
 * the fallback version, which the template excludes. `vp` commands apply a version
 * that the project declares, also when `vp env current` cannot resolve it.
 *
 * Returns `undefined` when only the npm of the current Node.js can install the project.
 */
export async function keepTemplateNode(
  projectPath: string,
  node: TemplateNode,
): Promise<ProjectNode | undefined> {
  const undeclared = await usesFallbackNode(projectPath);
  if (undeclared) {
    if (await needsCurrentNpm(projectPath, node)) {
      return undefined;
    }
    applyTemplateNode(node, process.env);
  }
  return { version: node.version, undeclared };
}

/**
 * Whether npm installs the project, and the npm version that the template declares matches
 * the npm of the current Node.js, but not the npm of `node`.
 */
async function needsCurrentNpm(projectPath: string, node: TemplateNode): Promise<boolean> {
  const { devEngines } = readJsonFile(path.join(projectPath, 'package.json'));
  const declared = isObjectValue(devEngines) ? devEngines.packageManager : undefined;
  if (!declared || !(await usesSystemFirstNpm(projectPath))) {
    return false;
  }
  // Both versions are the same when a system npm is before Node.js on PATH.
  const matches = async (envs?: NodeJS.ProcessEnv) => {
    const version = await readProjectCommand(projectPath, ['npm', '--version'], { envs });
    return version && isValid(version) ? acceptsNpm(declared, version) : undefined;
  };
  const envs = { ...process.env };
  applyTemplateNode(node, envs);
  return (await matches()) === true && (await matches(envs)) === false;
}

/**
 * Whether `vp install` uses an npm that Vite+ does not manage in `projectPath`. The package
 * manager that runs the template can be another one.
 */
async function usesSystemFirstNpm(projectPath: string): Promise<boolean> {
  const { package_manager: selected } = await readVpEnv(['current'], projectPath);
  return (
    isObjectValue(selected) &&
    selected.name === PackageManager.npm &&
    selected.mode === 'system_first'
  );
}

/** Whether npm `version` installs a project with this `devEngines.packageManager`. */
function acceptsNpm(declared: JsonValue, version: string): boolean {
  const packageManagers = [declared].flat().filter(isObjectValue);
  // npm applies only the last `onFail`. The default is `error`.
  const onFail = packageManagers.at(-1)?.onFail;
  return (
    onFail === 'ignore' ||
    onFail === 'warn' ||
    packageManagers.some(
      ({ name, version: range = '*' }) =>
        name === PackageManager.npm && typeof range === 'string' && satisfies(version, range),
    )
  );
}

/** Whether nothing in `projectPath` and its parents selects a Node.js version. */
async function usesFallbackNode(projectPath: string): Promise<boolean> {
  return isFallbackSource((await readCurrentNode(projectPath)).source);
}

/** The output of a command that runs like the `vp` commands in a project, or `undefined` when it fails. */
async function readProjectCommand(
  projectPath: string,
  args: Array<string>,
  options?: { envs?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<string | undefined> {
  return await readOutput({ ...getVpCommand(['exec', ...args]), cwd: projectPath, ...options });
}

/**
 * Read the version that runs `vp` commands in an installed project. `vp env current`
 * can name a newer one: for a range, these commands prefer an installed release.
 */
export async function readProjectNodeVersion(projectPath: string): Promise<string | undefined> {
  const args = ['node', '-p', 'process.versions.node'];
  const version = await readProjectCommand(projectPath, args, { timeoutMs: 10_000 });
  return version && isValid(version) ? version : undefined;
}

/**
 * Whether the package manager is the npm that comes with the current Node.js, as after
 * `vp env off npm` without a system npm before it on PATH. Another Node.js release then has
 * another npm, also when `VP_PACKAGE_MANAGER` selects a version, because only an npm that
 * Vite+ manages applies it.
 */
export function usesBundledNpm(workspaceInfo: WorkspaceInfo): boolean {
  const { packageManager, downloadPackageManager } = workspaceInfo;
  return (
    packageManager === PackageManager.npm &&
    isSamePath(downloadPackageManager.binPrefix, path.dirname(process.execPath))
  );
}

/**
 * Use the Node.js version that a new project declares for the commands that set it up. After
 * `vp env off node`, `vp install` would use the fallback version that runs this process,
 * because it is first on `PATH`.
 */
async function applyDeclaredNode(projectPath: string): Promise<ProjectNode | undefined> {
  // `applyTemplateNode()` sets `VP_NODE_VERSION` for a project that declares no version.
  if (
    !getFallbackSource() ||
    process.env.VP_NODE_VERSION ||
    (await usesFallbackNode(projectPath))
  ) {
    return undefined;
  }
  // This downloads the declared version, like the install.
  const node = await readNodeInstall({ args: ['exec'], cwd: projectPath });
  if (!node) {
    return undefined;
  }
  replaceNodeOnPath(node, process.env);
  return { version: node.version };
}

/**
 * Prepare the commands that set up a new project for the Node.js and the npm of that project.
 *
 * Returns the Node.js version of the project when it can differ from the one that runs `vp create`.
 */
export async function setUpProjectNode(
  workspaceInfo: WorkspaceInfo,
  projectPath: string,
  isNewPin: boolean,
): Promise<ProjectNode | undefined> {
  const declaredNode = await applyDeclaredNode(projectPath);
  return (await updateBundledNpm(workspaceInfo, projectPath, isNewPin)) ?? declaredNode;
}

/** Set the npm version that `vp create` declared in a project. Without a version, each npm matches. */
function setNpmPin(projectPath: string, version?: string) {
  editJsonFile<{ devEngines: JsonObject }>(path.join(projectPath, 'package.json'), (pkg) => {
    pkg.devEngines.packageManager = {
      name: PackageManager.npm,
      ...(version && { version }),
      onFail: 'download',
    };
    return pkg;
  });
}

/**
 * Update `workspaceInfo` and a new `devEngines.packageManager` to the bundled npm that
 * installs the project, because npm rejects the version of another npm. Call this when the
 * project declares npm: otherwise a `pnpm-workspace.yaml` makes `vp exec` download pnpm.
 *
 * Returns the Node.js version of the project when it is not the one that runs `vp create`.
 */
export async function updateBundledNpm(
  workspaceInfo: WorkspaceInfo,
  projectPath: string,
  isNewPin: boolean,
): Promise<ProjectNode | undefined> {
  if (!usesBundledNpm(workspaceInfo)) {
    return undefined;
  }
  const current = await readCurrentNode(projectPath);
  if (isFallbackSource(current.source) && current.version === process.versions.node) {
    // The Node.js that runs this process installs the project too.
    return undefined;
  }
  if (isNewPin) {
    // A failed download must not leave a version that a later install rejects.
    setNpmPin(projectPath);
  }
  // These commands download the Node.js release that the project declares, like the install.
  const version = await readProjectCommand(projectPath, ['npm', '--version']);
  const [node, nodeVersion] = await Promise.all([
    readProjectCommand(projectPath, ['node', '-p', 'process.execPath']),
    readProjectNodeVersion(projectPath),
  ]);
  if (!version || !isValid(version) || !node) {
    return undefined;
  }
  if (isNewPin) {
    setNpmPin(projectPath, version);
  }
  const { downloadPackageManager } = workspaceInfo;
  const binPrefix = path.dirname(node);
  const binPaths = Object.fromEntries(
    Object.entries(downloadPackageManager.binPaths).map(([name, file]) => [
      name,
      path.join(binPrefix, path.basename(file)),
    ]),
  );
  workspaceInfo.packageManagerVersion = version;
  workspaceInfo.downloadPackageManager = {
    ...downloadPackageManager,
    version,
    binPrefix,
    binPaths,
  };
  return nodeVersion ? { version: nodeVersion } : undefined;
}
