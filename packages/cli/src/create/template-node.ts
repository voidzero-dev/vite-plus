import path from 'node:path';

import { log } from '@voidzero-dev/vite-plus-prompts';
import { compareReversed, satisfies, tryParseRange } from 'verkit';

import cliPackage from '../../package.json' with { type: 'json' };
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

/** The JSON output of a `vp env` command, or `undefined` when the command fails. */
async function readVpEnv(args: Array<string>, cwd: string): Promise<JsonObject | undefined> {
  try {
    const { exitCode, stdout } = await runCommandSilently({
      ...getVpCommand(['env', ...args, '--json']),
      cwd,
      envs: process.env,
      // A slow request for the Node.js index must not block a template that can run without it.
      timeoutMs: 10_000,
    });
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
  const { exitCode, stdout, stderr } = await runCommandSilently({
    ...getVpCommand(['env', 'exec', '--node', version, 'node', '-p', 'process.execPath']),
    cwd,
    envs: process.env,
  });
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
  delete envs.VP_RESOLVE_SOURCE;
}

/**
 * Find the Node.js version for the commands that set up the new project.
 *
 * `vp` commands in the project apply a version that it declares. In a project
 * without one they would use the fallback version, which the template excludes,
 * so the rest of this run keeps `node`.
 */
export async function resolveProjectNode(
  projectPath: string,
  node: TemplateNode,
): Promise<ProjectNode> {
  const current = (await readVpEnv(['current', 'node'], projectPath))?.node;
  const { version, source, installed } = isObjectValue(current) ? current : {};
  const undeclared = isFallbackSource(source);
  if (typeof version === 'string' && !undeclared) {
    // For a range, `vp install` uses an installed release before it downloads a newer one.
    return { version: installed === true ? version : node.version };
  }
  applyTemplateNode(node, process.env);
  return undeclared ? { version: node.version, undeclared } : { version: node.version };
}
