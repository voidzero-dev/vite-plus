import fs from 'node:fs';
import path from 'node:path';

import { log } from '@voidzero-dev/vite-plus-prompts';
import colors from 'picocolors';
import { isScalar, isSeq, parseDocument } from 'yaml';

import type { WorkspaceInfo } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import type { TemplateBuildPolicy } from '../../utils/approve-builds.ts';
import { getLocalVpCommand, runCommand, runCommandSilently } from '../../utils/command.ts';
import { errorMessage } from '../../utils/error.ts';
import { isObjectValue } from '../../utils/json-value.ts';
import { editJsonFile, readJsonFile } from '../../utils/json.ts';
import type { PublishedRelease } from '../../utils/package.ts';
import {
  checkNpmPackageExists,
  fetchPublishedRelease,
  splitPackageSpecifier,
} from '../../utils/package.ts';
import type { CommandRunSummary } from '../../utils/prompts.ts';
import { accent } from '../../utils/terminal.ts';
import { CREATE_DLX } from '../../utils/user-agent.ts';
import { findPackageJsonFilesFromPatterns, isYarnClassicWorkspace } from '../../utils/workspace.ts';
import type { YamlMapping } from '../../utils/yaml.ts';
import { isYamlMapping, readYamlFile } from '../../utils/yaml.ts';
import type { ExecutionWithProjectDir } from '../command.ts';
import { runCommandAndDetectProjectDir } from '../command.ts';
import type { TemplateNode } from '../template-node.ts';
import {
  applyTemplateNode,
  getFallbackSource,
  keepTemplateNode,
  logTemplateNode,
  matchesCurrentNode,
  selectTemplateNode,
  usesBundledNpm,
} from '../template-node.ts';
import { getPackageManagerSpecifier, resolveTemplateRelease } from '../template-release.ts';
import { ensureGitignoreFolder } from '../utils.ts';
import type { TemplateInfo } from './types.ts';
import { TemplateType } from './types.ts';

const { gray, yellow } = colors;
const standalonePnpmConfigKeys = new Set(['packages', 'allowBuilds', 'onlyBuiltDependencies']);

interface TemplateSelection {
  /** The template package with the version to run. */
  specifier: string;
  node: TemplateNode | undefined;
}

/**
 * Select the template version that the package manager runs, and a Node.js release
 * for its `engines.node`. `published` is the version that the registry reports.
 */
async function selectTemplateRelease(
  workspaceInfo: WorkspaceInfo,
  { command: template, envs, interactive }: TemplateInfo,
  published: PublishedRelease,
  silent: boolean,
): Promise<TemplateSelection> {
  const { name } = splitPackageSpecifier(template);
  const cwd = workspaceInfo.rootDir;
  const select = async (
    selectEnvs: NodeJS.ProcessEnv,
    previous?: TemplateSelection,
  ): Promise<TemplateSelection> => {
    const release = await resolveTemplateRelease(template, workspaceInfo, selectEnvs);
    const specifier = release ?? template;
    if (specifier === previous?.specifier) {
      return previous;
    }
    const { nodeRange: range } =
      release && release !== `${name}@${published.version}`
        ? await fetchPublishedRelease(release)
        : published;
    const node = range
      ? await selectTemplateNode({ template, range, cwd, interactive, silent })
      : undefined;
    // Without another Node.js, let the package manager select the version. For a specifier
    // without one, npm prefers a release that supports the current Node.js.
    const canRun = node !== undefined || range === undefined || matchesCurrentNode(range);
    return { specifier: canRun ? specifier : template, node };
  };
  const selection = await select(envs);
  const usesNodeNpm = usesBundledNpm(workspaceInfo) || isYarnClassicWorkspace(workspaceInfo);
  if (selection.node && !selection.node.nodeOnlyDir && usesNodeNpm) {
    // The npm of the selected Node.js runs the template. It can reject this version, because
    // an older npm ignores a setting such as `min-release-age`. So ask that npm too.
    const nodeEnvs = { ...envs };
    applyTemplateNode(selection.node, nodeEnvs);
    return await select(nodeEnvs, selection);
  }
  return selection;
}

export async function executeRemoteTemplate(
  workspaceInfo: WorkspaceInfo,
  templateInfo: TemplateInfo,
  options?: { silent?: boolean },
): Promise<ExecutionWithProjectDir> {
  const silent = options?.silent ?? false;
  if (!silent) {
    log.step('Generating project…');
  }

  const isLocalTemplate = templateInfo.command === 'node';
  const isDegitTemplate = templateInfo.command === 'degit';
  let templateNode: TemplateNode | undefined;
  if (!isLocalTemplate && !isDegitTemplate) {
    // templateInfo.command is the npm package name (e.g. "create-vite", "@tanstack/cli")
    const template = templateInfo.command;
    // A new package uses the Node.js version of its workspace, so only a new project can differ.
    const canSelectNode = getFallbackSource() !== undefined && !workspaceInfo.isMonorepo;
    const [packageExists, published] = await Promise.all([
      checkNpmPackageExists(template),
      canSelectNode ? fetchPublishedRelease(template) : undefined,
    ]);
    if (!packageExists) {
      if (!silent) {
        log.error(
          `Template "${template}" not found on npm. Run ${yellow('vp create --list')} to see available templates.`,
        );
      }
      return { exitCode: 1 };
    }
    if (published?.nodeRange && !matchesCurrentNode(published.nodeRange)) {
      const selection = await selectTemplateRelease(workspaceInfo, templateInfo, published, silent);
      // Run that version also when a cache or a global installation has another one.
      templateInfo.command = selection.specifier;
      templateNode = selection.node;
    }
  }

  const defaultNode =
    getFallbackSource() === 'default'
      ? `Node.js ${accent(process.versions.node)} from your Vite+ global default`
      : undefined;
  if (templateNode) {
    applyTemplateNode(templateNode, templateInfo.envs);
  }
  if (!silent) {
    if (templateNode) {
      logTemplateNode(templateNode, templateInfo.command);
    } else if (defaultNode) {
      log.info(`Using ${defaultNode}`);
    }
  }

  let result: ExecutionWithProjectDir;
  if (isLocalTemplate) {
    // Template found locally - execute directly
    const { command, args, envs } = templateInfo;
    if (!silent) {
      log.info(`Running: ${gray(`${command} ${args.join(' ')}`)}`);
    }
    result = await runCommandAndDetectProjectDir(
      { command, args, cwd: workspaceInfo.rootDir, envs },
      templateInfo.parentDir,
      templateInfo.requestedDir,
    );
  } else {
    // TODO: prompt for project name if not provided for degit
    // Template not found - use package manager runner (npx/pnpm dlx/etc.)
    result = await runRemoteTemplateCommand(
      workspaceInfo,
      workspaceInfo.rootDir,
      templateInfo,
      true,
      silent,
    );
  }

  const exitCode = result.exitCode;
  // Provide troubleshooting tips
  if (exitCode === 127) {
    log.info(yellow('\nTroubleshooting:'));
    log.info(`  ${gray('•')} Command not found. Make sure Node.js is installed`);
    // log.info(`  ${gray('•')} Check if ${command} is available in PATH`);
  } else if (isDegitTemplate && exitCode !== 0) {
    log.info(yellow('\nTroubleshooting:'));
    log.info(`  ${gray('•')} Make sure the repository exists`);
    log.info(`  ${gray('•')} Check your internet connection`);
    log.info(`  ${gray('•')} Repository might be private (requires authentication)`);
  } else if (defaultNode && !templateNode && exitCode !== 0) {
    log.info(
      [
        `vp create used ${defaultNode}.`,
        `${gray('•')} If the template needs a newer version, run ${accent('vp env default lts')} to change that default`,
        `${gray('•')} Run ${accent('vp env current')} to see which version Vite+ uses and why`,
      ].join('\n'),
    );
  }
  if (templateNode && exitCode === 0 && result.projectDir) {
    const projectPath = path.join(workspaceInfo.rootDir, result.projectDir);
    result.node = await keepTemplateNode(projectPath, templateNode);
    if (!result.node && !silent) {
      log.info(
        `Using Node.js ${accent(process.versions.node)} for the new project because it excludes the npm version of Node.js ${accent(templateNode.version)}`,
      );
    }
  }
  return result;
}

export function removeStandalonePnpmConfig(
  rootDir: string,
  projectDir: string,
): TemplateBuildPolicy | undefined {
  const projectPath = path.join(rootDir, projectDir);
  const workspacePath = path.join(projectPath, 'pnpm-workspace.yaml');
  const rootWorkspacePath = path.join(rootDir, 'pnpm-workspace.yaml');
  if (!fs.existsSync(workspacePath) || !fs.existsSync(rootWorkspacePath)) {
    return undefined;
  }
  let config: YamlMapping | null;
  try {
    config = readYamlFile(workspacePath);
  } catch {
    return undefined;
  }
  const keys = Object.keys(config ?? {});
  if (!config || keys.length === 0) {
    return undefined;
  }
  const { allowBuilds, onlyBuiltDependencies, packages } = config;
  const canRemove =
    keys.every((key) => standalonePnpmConfigKeys.has(key)) &&
    (!Object.hasOwn(config, 'packages') ||
      (Array.isArray(packages) && packages.length === 1 && packages[0] === '.'));
  const rules = isYamlMapping(allowBuilds) ? Object.entries(allowBuilds) : [];
  const denied = new Set(
    rules
      .filter(([, value]) => value === false)
      .map(([specifier]) => splitPackageSpecifier(specifier).name),
  );
  if (!canRemove && denied.size === 0) {
    return undefined;
  }

  const rootDoc = parseDocument(fs.readFileSync(rootWorkspacePath, 'utf8'));
  const rootPackages = rootDoc.get('packages', true);
  if (rootDoc.errors.length > 0 || !isSeq(rootPackages)) {
    return undefined;
  }
  const patterns = rootPackages.items.map((item) => (isScalar(item) ? item.value : undefined));
  if (
    !patterns.every((pattern) => typeof pattern === 'string') ||
    !findPackageJsonFilesFromPatterns(patterns, rootDir).some(
      (file) => path.relative(projectPath, file) === 'package.json',
    )
  ) {
    return undefined;
  }

  // A workspace member can retain its template config and still have builds
  // pending at the root. Its denials apply even when cleanup keeps the file.
  if (!canRemove) {
    return { allowed: new Set(), denied };
  }
  let builds: Array<unknown> = Array.isArray(onlyBuiltDependencies)
    ? Array.from<unknown>(onlyBuiltDependencies)
    : [];
  for (const [specifier, value] of rules) {
    if (value === true) {
      builds.push(specifier);
    }
  }

  const lockfilePath = path.join(projectPath, 'pnpm-lock.yaml');
  const rootNpmrcPath = path.join(rootDir, '.npmrc');
  const removeLockfile =
    fs.existsSync(lockfilePath) &&
    !rootDoc.has('include') &&
    rootDoc.get('sharedWorkspaceLockfile') !== false &&
    rootDoc.get('shared-workspace-lockfile') !== false &&
    !(
      fs.existsSync(rootNpmrcPath) &&
      /^\uFEFF?[ \t]*shared-workspace-lockfile[ \t]*=[ \t]*(?:false|"false"|'false')[ \t]*(?:[#;].*)?$/m.test(
        fs.readFileSync(rootNpmrcPath, 'utf8'),
      )
    );

  editJsonFile(path.join(projectPath, 'package.json'), (pkg) => {
    if (!isObjectValue(pkg.pnpm) || !Object.hasOwn(pkg.pnpm, 'onlyBuiltDependencies')) {
      return undefined;
    }
    const manifestBuilds = pkg.pnpm.onlyBuiltDependencies;
    builds = builds.concat(Array.isArray(manifestBuilds) ? manifestBuilds : []);
    delete pkg.pnpm.onlyBuiltDependencies;
    if (Object.keys(pkg.pnpm).length === 0) {
      delete pkg.pnpm;
    }
    return pkg;
  });

  const npmrcPath = path.join(projectPath, '.npmrc');
  if (fs.existsSync(npmrcPath)) {
    const contents = fs.readFileSync(npmrcPath, 'utf8');
    const remaining = contents.replaceAll(
      /^(\uFEFF?)[ \t]*ignore-workspace-root-check[ \t]*=[ \t]*true[ \t]*(?:\r?\n|$)/gm,
      '$1',
    );
    if (remaining !== contents) {
      if (remaining.trim()) {
        fs.writeFileSync(npmrcPath, remaining);
      } else {
        fs.unlinkSync(npmrcPath);
      }
    }
  }

  if (removeLockfile) {
    fs.rmSync(lockfilePath, { force: true });
  }
  fs.unlinkSync(workspacePath);
  return {
    allowed: new Set(builds.filter((name): name is string => typeof name === 'string')),
    denied,
  };
}

export async function runRemoteTemplateCommand(
  workspaceInfo: WorkspaceInfo,
  cwd: string,
  templateInfo: TemplateInfo,
  detectCreatedProjectDir?: boolean,
  silent = false,
): Promise<ExecutionWithProjectDir> {
  autoFixRemoteTemplateCommand(templateInfo, workspaceInfo);
  // Keep template flags such as `--help` out of the CLI's own options.
  const dlxArgs = ['dlx', '--', templateInfo.command, ...templateInfo.args];
  // An older global `vp` could pick a different Node.js outside the project.
  const options = {
    ...getLocalVpCommand([CREATE_DLX, ...dlxArgs]),
    cwd,
    envs: {
      ...templateInfo.envs,
      VP_PACKAGE_MANAGER: getPackageManagerSpecifier(workspaceInfo),
    },
  };

  if (!silent) {
    log.info(`Running: ${gray(`vp ${dlxArgs.join(' ')}`)}`);
  }
  if (detectCreatedProjectDir) {
    return await runCommandAndDetectProjectDir(
      options,
      templateInfo.parentDir,
      templateInfo.requestedDir,
    );
  }
  if (silent) {
    return await runCommandSilently(options);
  }
  return await runCommand(options);
}

export function autoFixRemoteTemplateCommand(
  templateInfo: TemplateInfo,
  workspaceInfo: WorkspaceInfo,
) {
  // @tanstack/cli@latest, create-vite@latest
  let packageName = templateInfo.command;
  const indexOfAt = packageName.indexOf('@', 2);
  if (indexOfAt !== -1) {
    packageName = packageName.slice(0, indexOfAt);
  }
  if (packageName === 'create-vite') {
    // don't run dev server after installation
    // https://github.com/vitejs/vite/blob/main/packages/create-vite/src/index.ts#L46
    // Don't present the Rolldown option.
    templateInfo.args.push('--no-immediate', '--no-rolldown');
  } else if (packageName === '@tanstack/cli') {
    // ensure create command is used
    if (templateInfo.args[0] !== 'create') {
      templateInfo.args.unshift('create');
    }
    // don't run npm install after project creation
    // Skip automatic toolchain setup.
    templateInfo.args.push('--no-install', '--no-toolchain');
  } else if (packageName === 'sv') {
    // ensure create command is used
    if (templateInfo.args[0] !== 'create') {
      templateInfo.args.unshift('create');
    }
    // don't run npm install after project creation
    templateInfo.args.push('--no-install');
  } else if (packageName === 'create-react-router') {
    // Vite+ owns repository initialization and hooks. create-react-router also
    // creates an initial commit, which can fail when Git identity is unset and
    // abort the rest of the Vite+ integration.
    templateInfo.args.push('--no-git-init');
  }

  if (workspaceInfo.isMonorepo) {
    // don't run git init on monorepo
    if (packageName === 'create-nuxt') {
      templateInfo.args.push('--no-gitInit');
    } else if (packageName === '@tanstack/cli') {
      templateInfo.args.push('--no-git');
    }
  }
}

export function shouldGenerateTanStackRoutes({ type, command, args }: TemplateInfo): boolean {
  return (
    type === TemplateType.remote &&
    splitPackageSpecifier(command).name === '@tanstack/cli' &&
    !args.includes('--no-install')
  );
}

export async function generateTanStackRoutes(
  workspaceInfo: WorkspaceInfo,
  cwd: string,
  installStatus: CommandRunSummary['status'],
) {
  if (installStatus !== 'installed') {
    return;
  }
  try {
    const { mode, framework } = readJsonFile(path.join(cwd, '.cta.json'));
    if (mode !== 'file-router' || (framework !== 'react' && framework !== 'solid')) {
      return;
    }
    const { scripts } = readJsonFile(path.join(cwd, 'package.json'));
    const script = isObjectValue(scripts) ? scripts['generate-routes'] : undefined;
    if (typeof script !== 'string' || script.length === 0) {
      return;
    }
  } catch {
    return;
  }

  const { packageManager, downloadPackageManager } = workspaceInfo;
  const retryArgs = ['run', 'generate-routes'];
  if (packageManager === PackageManager.bun) {
    retryArgs.unshift('--bun');
  }
  // pnpm run can reinstall after pnpm install updates minimumReleaseAgeExclude.
  const args =
    packageManager === PackageManager.pnpm
      ? ['--config.verify-deps-before-run=false', ...retryArgs]
      : retryArgs;
  log.step('Generating TanStack route tree…');
  try {
    const { exitCode, stdout, stderr } = await runCommandSilently({
      command: downloadPackageManager.binPaths[packageManager],
      args,
      cwd,
      envs: process.env,
    });
    if (exitCode === 0) {
      // With the Netlify host, the build writes `.netlify/`, which the template's `.gitignore` doesn't list.
      if (fs.existsSync(path.join(cwd, '.netlify'))) {
        ensureGitignoreFolder(cwd, '.netlify');
      }
      return;
    }
    log.info(stdout.toString());
    log.error(stderr.toString());
  } catch (error) {
    log.error(errorMessage(error));
  }
  log.warn(
    `TanStack route generation failed. Run \`${packageManager} ${retryArgs.join(' ')}\` in the new app to retry.`,
  );
}
