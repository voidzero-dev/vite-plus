import path from 'node:path';

import { log } from '@voidzero-dev/vite-plus-prompts';
import { compareReversed, isValid, satisfies, tryParseRange } from 'verkit';

import cliPackage from '../../package.json' with { type: 'json' };
import type { RunCommandResult } from '../utils/command.ts';
import { getVpCommand, runCommandSilently } from '../utils/command.ts';
import type { JsonObject, JsonValue } from '../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../utils/json-value.ts';
import { splitPackageSpecifier } from '../utils/package.ts';
import { getSilentSpinner, getSpinner } from '../utils/spinner.ts';
import { accent } from '../utils/terminal.ts';
import { prependToPathToEnvs } from './command.ts';

/** The Node.js release that runs a template in place of the fallback version. */
export interface TemplateNode {
  version: string;
  binDir: string;
}

/** The Node.js version of a new project whose template did not run on the fallback version. */
export interface ProjectNode {
  version: string;
  /** Set when the project declares no version, so that Vite+ uses the fallback version in it. */
  undeclared?: true;
}

interface NodeRelease {
  version: string;
  lts: boolean;
  installed: boolean;
}

/**
 * Whether the global CLI selected the current Node.js as a fallback: the global
 * default, or the latest LTS. A version from the session or a project is the
 * choice of the user, so a template must run on it.
 */
export function isFallbackNode(): boolean {
  const { VP_CLI_BIN, VP_RESOLVE_SOURCE } = process.env;
  return VP_CLI_BIN !== undefined && isFallbackSource(VP_RESOLVE_SOURCE);
}

function isFallbackSource(source: JsonValue | undefined): boolean {
  return source === 'default' || source === 'lts';
}

/** Run the global CLI to read its output. */
function runVp(args: Array<string>, cwd: string, timeoutMs?: number): Promise<RunCommandResult> {
  return runCommandSilently({
    ...getVpCommand(args),
    cwd,
    // `VP_LOG` writes logs to stdout too.
    envs: { ...process.env, VP_LOG: undefined },
    timeoutMs,
  });
}

/** The JSON output of a `vp env` command, or `undefined` when the command fails. */
async function readVpEnv(args: Array<string>, cwd: string): Promise<JsonObject | undefined> {
  try {
    // A slow request for the Node.js index must not block a template that can run without it.
    const { exitCode, stdout } = await runVp(['env', ...args, '--json'], cwd, 10_000);
    return exitCode === 0 ? parseJsonObject(stdout.toString()) : undefined;
  } catch {
    return undefined;
  }
}

async function listNodeReleases(cwd: string): Promise<Array<NodeRelease>> {
  const index = await readVpEnv(['list-remote', 'node', '--all'], cwd);
  const node = (index ?? (await readVpEnv(['list', 'node'], cwd)))?.node;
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

/**
 * Select a Node.js release for a template whose `engines.node` excludes the
 * current one. Call this only when `isFallbackNode()` is true.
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
  const current = process.versions.node;
  // npm accepts a pre-release such as a nightly build for `>=24` too.
  if (!tryParseRange(range) || satisfies(current, range, { includePrerelease: true })) {
    return undefined;
  }
  const release = findNodeRelease(await listNodeReleases(cwd), range);
  if (!release) {
    return undefined;
  }

  const { version, installed } = release;
  const { name } = splitPackageSpecifier(template);
  const spinner = silent || installed ? getSilentSpinner() : getSpinner(interactive);
  spinner.start(`Node.js ${version} installing for ${name}...`);
  // This command downloads a missing release, and shows that the release starts on this system.
  const { exitCode, stdout, stderr } = await runVp(
    ['env', 'exec', '--node', version, 'node', '-p', 'process.execPath'],
    cwd,
  );
  if (exitCode !== 0) {
    spinner.stop(`Node.js ${version} is not available`);
    if (!silent) {
      log.warn(stderr.toString().trim());
    }
    return undefined;
  }
  spinner.stop(`Node.js ${version} installed`);

  if (!silent) {
    const globalDefault =
      process.env.VP_RESOLVE_SOURCE === 'default'
        ? `\nYour Vite+ global default stays ${accent(current)}`
        : '';
    log.info(
      `Using Node.js ${accent(version)} because ${name} requires ${accent(range)}${globalDefault}`,
    );
  }
  return { version, binDir: path.dirname(stdout.toString().trim()) };
}

/** Make child processes with `envs` use `node`, like `vp env exec --node`. */
export function applyTemplateNode(node: TemplateNode, envs: NodeJS.ProcessEnv) {
  prependToPathToEnvs(node.binDir, envs, { moveToFront: true });
  envs.VP_NODE_VERSION = node.version;
}

/**
 * Keep `node` for the commands that set up the new project, unless the project
 * declares a version, which `vp` commands in it apply. Without a declaration,
 * they would use the fallback version, which the template excludes.
 */
export async function keepTemplateNode(
  projectPath: string,
  node: TemplateNode,
): Promise<ProjectNode> {
  const current = (await readVpEnv(['current', 'node'], projectPath))?.node;
  const source = isObjectValue(current) ? current.source : undefined;
  const undeclared = isFallbackSource(source);
  if (source === undefined || undeclared) {
    applyTemplateNode(node, process.env);
  }
  return undeclared ? { version: node.version, undeclared } : { version: node.version };
}

/**
 * Read the version that runs `vp` commands in an installed project. `vp env current`
 * can name a newer one: for a range, these commands prefer an installed release.
 */
export async function readProjectNodeVersion(projectPath: string): Promise<string | undefined> {
  try {
    const args = ['exec', 'node', '-p', 'process.versions.node'];
    const { exitCode, stdout } = await runVp(args, projectPath, 10_000);
    const version = stdout.toString().trim();
    return exitCode === 0 && isValid(version) ? version : undefined;
  } catch {
    return undefined;
  }
}
