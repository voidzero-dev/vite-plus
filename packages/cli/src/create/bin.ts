import fs from 'node:fs';
import path from 'node:path';

import { intro, log as promptLog, spinner } from '@voidzero-dev/vite-plus-prompts';

import { getPackageManagerOverride, parseCreateArgs, vitePlusHeader } from '../../binding/index.js';
import {
  addFrameworkShim,
  collectProjectDependencyNames,
  createCatalogDependencyResolver,
  detectEslintProject,
  detectFramework,
  detectPrettierProject,
  detectTsupProject,
  hasFrameworkShim,
  injectCreateDefaultTemplate,
  ignoreTanStackRouteTrees,
  disableLifecycleHooksSetup,
  installGitHooks,
  keepRepositoryHooks,
  keepsOxfmt,
  preflightGitHooksSetup,
  promptEslintMigration,
  promptPrettierMigration,
  promptTsupMigration,
  rewriteMonorepo,
  rewriteMonorepoProject,
  rewriteStandaloneProject,
  setPackageManager,
  shouldSkipStagedMigrationForHooks,
  workspaceSupportsCatalog,
} from '../migration/migrator.ts';
import type { WorkspaceInfo, WorkspacePackage } from '../types/index.ts';
import { DependencyType, PackageManager } from '../types/index.ts';
import { isPackageManager } from '../types/package.ts';
import {
  COPILOT_AGENT_ID,
  detectExistingAgentTargetPaths,
  selectAgentTargets,
  writeAgentInstructions,
  writeCopilotSetupWorkflow,
} from '../utils/agent.ts';
import type { TemplateBuildPolicy } from '../utils/approve-builds.ts';
import { approveInstallBuilds } from '../utils/approve-builds.ts';
import { unwrapCliParseOutcome } from '../utils/cli-parse.ts';
import { cancelAndExit, multiselect, select, text } from '../utils/cli-prompts.ts';
import { isForceOverrideMode, SKIP_LIFECYCLE_CONFIG_ENV } from '../utils/constants.ts';
import { documentationUrl } from '../utils/documentation.ts';
import { detectExistingEditors, selectEditors, writeEditorConfigs } from '../utils/editor.ts';
import { errorMessage } from '../utils/error.ts';
import { findGitRoot, initGitRepository } from '../utils/git.ts';
import { renderCliDoc } from '../utils/help.ts';
import { readJsonFile } from '../utils/json.ts';
import { hasOwnKey } from '../utils/object.ts';
import { hasVitePlusDependency } from '../utils/package.ts';
import { displayRelative } from '../utils/path.ts';
import type { CommandRunSummary } from '../utils/prompts.ts';
import {
  defaultInteractive,
  promptGitHooks,
  resolveGitInit,
  runViteFmt,
  runViteInstall,
  selectPackageManager,
} from '../utils/prompts.ts';
import { accent, muted, log, printHeader, success } from '../utils/terminal.ts';
import { widenTsconfigInclude } from '../utils/tsconfig.ts';
import {
  detectWorkspace,
  discoverWorkspacePackages,
  isYarnClassicWorkspace,
  updatePackageJsonWithDeps,
  updateWorkspaceConfig,
} from '../utils/workspace.ts';
import type { ExecutionWithProjectDir, ExistingProject } from './command.ts';
import { isProjectReplaced, readExistingProject } from './command.ts';
import { discoverTemplate, inferParentDir, inferRemoteRepoName } from './discovery.ts';
import { getInitialTemplateOptions } from './initial-template-options.ts';
import type { CreateTemplateEntry } from './org-manifest.ts';
import { CreateConfigSchemaError } from './org-manifest.ts';
import type { OrgResolution } from './org-resolve.ts';
import {
  getConfiguredCreate,
  getConfiguredDefaultTemplate,
  resolveOrgManifestForCreate,
} from './org-resolve.ts';
import {
  checkProjectDirExists,
  promptPackageNameAndTargetDir,
  promptTargetDir,
  selectReplacedPackage,
  suggestAvailableTargetDir,
} from './prompts.ts';
import { getRandomProjectName } from './random-name.ts';
import { registerLocalTemplate } from './register-template.ts';
import type { MergeResult, StagingArea } from './staging.ts';
import {
  createStagingArea,
  findKeptLintStagedConfig,
  findKeptViteConfig,
  mergeIntoTarget,
  relativeStagingDir,
} from './staging.ts';
import { showCreateSummary } from './summary.ts';
import type { ProjectNode } from './template-node.ts';
import { readProjectNodeVersion, setUpProjectNode } from './template-node.ts';
import {
  executeBuiltinTemplate,
  executeBundledTemplate,
  executeMonorepoTemplate,
  executeRemoteTemplate,
  generateTanStackRoutes,
  removeStandalonePnpmConfig,
  shouldGenerateTanStackRoutes,
} from './templates/index.ts';
import { BuiltinTemplate, TemplateType } from './templates/types.ts';
import { runTransition } from './transition.ts';
import {
  deriveDefaultPackageName,
  detectLauncherPackageManager,
  ensureCreateCatalogEntries,
  ensureDefaultGitignoreEntries,
  ensureGitignoreVsCodeEditorConfigs,
  formatLocalVpCommand,
  formatTargetDir,
  shouldConfigureEditorsForCreate,
  trackWorkspaceFiles,
  withDownloadedPackageManager,
  withProjectPackageManager,
} from './utils.ts';

const listTemplatesMessage = renderCliDoc({
  usage: 'vp create --list',
  summary: 'List available builtin and popular project templates.',
  documentationUrl: documentationUrl('/guide/create'),
  sections: [
    {
      title: 'Vite+ Built-in Templates',
      rows: [
        { label: 'vite:monorepo', description: 'Create a new monorepo' },
        { label: 'vite:application', description: 'Create a new application' },
        { label: 'vite:library', description: 'Create a new library' },
        { label: 'vite:generator', description: 'Scaffold a new code generator (monorepo only)' },
      ],
    },
    {
      title: 'Popular Templates (shorthand)',
      rows: [
        { label: 'vite', description: 'Official Vite templates (create-vite)' },
        {
          label: '@tanstack/start',
          description: 'TanStack applications (@tanstack/cli create)',
        },
        { label: 'next-app', description: 'Next.js application (create-next-app)' },
        { label: 'nuxt', description: 'Nuxt application (create-nuxt)' },
        { label: 'react-router', description: 'React Router application (create-react-router)' },
        { label: 'svelte', description: 'Svelte application (sv create)' },
        { label: 'vue', description: 'Vue application (create-vue)' },
      ],
    },
    {
      title: 'Examples',
      lines: [
        `  ${accent('vp create')} ${muted('# interactive mode')}`,
        `  ${accent('vp create vite')} ${muted('# shorthand for create-vite')}`,
        `  ${accent('vp create @tanstack/start')} ${muted('# shorthand for @tanstack/cli create')}`,
        `  ${accent('vp create <template> -- <options>')} ${muted('# pass options to the template')}`,
      ],
    },
    {
      title: 'Tip',
      lines: [`  You can use any npm template or git repo with ${accent('vp create')}.`],
    },
  ],
});

export interface Options {
  directory?: string;
  /** Scaffold into a non-empty directory without replacing the files already there. */
  keepExisting?: boolean;
  interactive: boolean;
  list: boolean;
  verbose: boolean;
  agent?: string | Array<string> | false;
  editor?: string | false;
  git?: boolean;
  hooks?: boolean;
  packageManager?: PackageManager;
  /**
   * Approve and run gated dependency build scripts without prompting. Useful in
   * non-interactive runs that need a ready-to-use project.
   */
  approveBuilds?: boolean;
  /** Re-apply a Bingo generator to an existing project (`--transition`). */
  transition: boolean;
  /** Allow `--transition` with uncommitted changes. */
  allowDirty: boolean;
}

function parseArgs() {
  const parsed = unwrapCliParseOutcome(parseCreateArgs(process.argv.slice(3)));

  return {
    templateName: parsed.templateName,
    options: {
      directory: parsed.directory,
      keepExisting: parsed.keepExisting ?? false,
      interactive: parsed.interactive ?? defaultInteractive(),
      list: parsed.list ?? false,
      verbose: parsed.verbose ?? false,
      agent: parsed.agent,
      editor: parsed.editor,
      git: parsed.git,
      hooks: parsed.hooks,
      packageManager: parsed.packageManager,
      approveBuilds: parsed.approveBuilds ?? false,
      transition: parsed.transition ?? false,
      allowDirty: parsed.allowDirty ?? false,
    } satisfies Options,
    templateArgs: parsed.templateArgs,
  };
}

function describeScaffold(templateName: string, templateArgs: Array<string>) {
  if (templateName === BuiltinTemplate.monorepo) {
    return 'Vite+ monorepo';
  }
  if (templateName === BuiltinTemplate.generator) {
    return 'generator scaffold';
  }
  if (templateName === BuiltinTemplate.library) {
    return 'TypeScript library';
  }

  const selectedTemplate = getTemplateOption(templateArgs);
  if (selectedTemplate) {
    return formatTemplateName(selectedTemplate);
  }

  if (templateName === BuiltinTemplate.application) {
    return 'Vite application';
  }

  return undefined;
}

function getTemplateOption(args: Array<string>) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--template' || arg === '-t') {
      return args[index + 1];
    }
    if (arg.startsWith('--template=')) {
      return arg.slice('--template='.length);
    }
  }
  return undefined;
}

function hasExplicitTargetDir(args: Array<string>) {
  return args[0] !== undefined && !args[0].startsWith('-');
}

function formatTemplateName(templateName: string) {
  const templateAliases = {
    lit: 'Lit',
    preact: 'Preact',
    react: 'React',
    'react-router': 'React Router',
    solid: 'Solid',
    svelte: 'Svelte',
    vanilla: 'Vanilla',
    vue: 'Vue',
  };
  const isTypeScript = templateName.endsWith('-ts');
  const baseName = isTypeScript ? templateName.slice(0, -3) : templateName;
  const frameworkName = hasOwnKey(templateAliases, baseName)
    ? templateAliases[baseName]
    : baseName
        .split(/[-_]/)
        .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
        .join(' ');

  return `${frameworkName} + ${isTypeScript ? 'TypeScript' : 'JavaScript'}`;
}

function getCopilotSetupRoot(projectRoot: string, isExistingMonorepo: boolean) {
  if (!isExistingMonorepo) {
    return projectRoot;
  }
  return findGitRoot(projectRoot) ?? projectRoot;
}

async function main() {
  const { templateName, options, templateArgs } = parseArgs();
  let compactOutput = !options.verbose;

  // #region Handle list flag
  if (options.list) {
    await showAvailableTemplates();
    return;
  }
  // #endregion

  // #region Prepare Stage
  if (options.interactive) {
    intro(vitePlusHeader());
  }

  if (options.transition) {
    await runTransition({
      templateName,
      templateArgs,
      directory: options.directory,
      interactive: options.interactive,
      allowDirty: options.allowDirty,
      approveBuilds: options.approveBuilds === true,
      verbose: options.verbose,
    });
    return;
  }

  // check --directory option is valid
  let targetDir = '';
  let packageName = '';
  if (options.directory) {
    const formatted = formatTargetDir(options.directory);
    if (formatted.error) {
      promptLog.error(formatted.error);
      cancelAndExit('The --directory option is invalid', 1);
    }
    targetDir = formatted.directory;
    packageName = formatted.packageName;
  }

  const cwd = process.cwd();
  const workspaceInfoOptional = await detectWorkspace(cwd);
  const isMonorepo = workspaceInfoOptional.isMonorepo;

  // For non-monorepo, always use cwd as rootDir.
  // detectWorkspace walks up to find the nearest package.json, but for `vp create`
  // in standalone mode, the project should be created relative to where the user is.
  if (!isMonorepo) {
    workspaceInfoOptional.rootDir = cwd;
    // The new project pins only the version. With the hash, the setup would
    // download a copy that the install of the new project does not use.
    workspaceInfoOptional.packageManagerHash = undefined;
  }
  const cwdRelativeToRoot =
    isMonorepo && workspaceInfoOptional.rootDir !== cwd
      ? displayRelative(cwd, workspaceInfoOptional.rootDir)
      : '';
  const isInSubdirectory = cwdRelativeToRoot !== '';
  const cwdUnderParentDir = isInSubdirectory
    ? workspaceInfoOptional.parentDirs.some(
        (dir) => cwdRelativeToRoot === dir || cwdRelativeToRoot.startsWith(`${dir}/`),
      )
    : true;
  const shouldOfferCwdOption = isInSubdirectory && !cwdUnderParentDir;

  // Interactive mode: prompt for template if not provided
  let selectedTemplateName = templateName ?? '';
  let selectedTemplateArgs = [...templateArgs];
  let selectedAgentTargetPaths: Array<string> | undefined;
  let shouldWriteCopilotSetupWorkflow = false;
  let selectedEditors: Awaited<ReturnType<typeof selectEditors>>;
  let selectedParentDir: string | undefined;
  let remoteTargetDir: string | undefined;
  let gitInitialized = false;
  let shouldSetupHooks = false;
  let bundled: Extract<OrgResolution, { kind: 'bundled' }> | undefined;
  let skipShorthandExpansion = false;
  let updatedRootConfig: string | undefined;
  const installArgs = process.env.CI ? ['--no-frozen-lockfile'] : undefined;

  // Local templates declared in `create.templates` are only offered inside a
  // monorepo and resolved by entry `name`. Inside a monorepo, read the default
  // template and the local templates in a single config evaluation. A schema
  // error is a real misconfiguration: exit cleanly with the message. An
  // unevaluable config only disables local templates: warn so a registered
  // name does not silently fall through to an npm package.
  let localTemplates: Array<CreateTemplateEntry> = [];
  if (isMonorepo) {
    try {
      const configuredCreate = await getConfiguredCreate(workspaceInfoOptional.rootDir, {
        throwOnReadError: true,
      });
      localTemplates = configuredCreate.templates;
      if (!selectedTemplateName && configuredCreate.defaultTemplate) {
        selectedTemplateName = configuredCreate.defaultTemplate;
      }
    } catch (error) {
      if (error instanceof CreateConfigSchemaError) {
        cancelAndExit(error.message, 1);
      }
      promptLog.warn(
        `Could not read \`create\` config from the workspace vite.config (${errorMessage(error)}); local templates are unavailable`,
      );
    }
  } else if (!selectedTemplateName) {
    let defaultTemplate: string | undefined;
    try {
      defaultTemplate = await getConfiguredDefaultTemplate(workspaceInfoOptional.rootDir);
    } catch (error) {
      if (error instanceof CreateConfigSchemaError) {
        cancelAndExit(error.message, 1);
      }
      throw error;
    }
    if (defaultTemplate) {
      selectedTemplateName = defaultTemplate;
    }
  }

  // Set once an org manifest produces the final specifier, so the local
  // `create.templates` match below is not re-applied to an org entry's
  // `template` value (e.g. an org entry `{ name: 'web', template: 'component' }`
  // must not be redirected to a local entry also named `component`).
  let resolvedByOrg = false;
  if (selectedTemplateName) {
    const resolved = await resolveOrgManifestForCreate({
      templateName: selectedTemplateName,
      isMonorepo,
      interactive: options.interactive,
    });
    if (resolved.kind === 'replaced') {
      selectedTemplateName = resolved.templateName;
      // Manifest entries are fully-qualified by their author; prevent
      // `expandCreateShorthand` from rewriting `@your-org/template-web`
      // into `@your-org/create-template-web`.
      skipShorthandExpansion = true;
      resolvedByOrg = true;
    } else if (resolved.kind === 'bundled') {
      bundled = resolved;
      resolvedByOrg = true;
    } else if (resolved.kind === 'escape-hatch') {
      selectedTemplateName = '';
    }
  }

  // Guard runs after the arg → `create.defaultTemplate` → @org resolution
  // chain so `--no-interactive` works with a configured default.
  if (!selectedTemplateName && !options.interactive) {
    console.error(`
A template name is required when running in non-interactive mode

Usage: vp create [TEMPLATE] [OPTIONS] [-- TEMPLATE_OPTIONS]

Example:
  ${muted('# Create a new application in non-interactive mode with a custom target directory')}
  vp create vite:application --no-interactive --directory=apps/my-app

Use \`vp create --list\` to list all available templates, or run \`vp create --help\` for more information.
`);
    process.exit(1);
  }

  if (!selectedTemplateName) {
    selectedTemplateName = await select({
      message: '',
      options: getInitialTemplateOptions(isMonorepo, localTemplates),
    });
  }

  // Resolve a `create.templates` entry: the picker value (and `vp create <name>`)
  // is the entry `name`; run its `template` specifier instead. Entry templates
  // are author-provided and fully qualified, so skip shorthand expansion. Skip
  // this when an org manifest already resolved the specifier — its `template`
  // is not a local picker selection and must not be re-matched locally.
  const matchedLocalTemplate = resolvedByOrg
    ? undefined
    : localTemplates.find((entry) => entry.name === selectedTemplateName);
  if (matchedLocalTemplate) {
    selectedTemplateName = matchedLocalTemplate.template;
    skipShorthandExpansion = true;
  }
  const isLocalTemplate = matchedLocalTemplate !== undefined;

  const isBuiltinTemplate = selectedTemplateName.startsWith('vite:');
  if (isBuiltinTemplate && !Object.values<string>(BuiltinTemplate).includes(selectedTemplateName)) {
    cancelAndExit(
      `Unknown builtin template "${selectedTemplateName}". Run ${accent('vp create --list')} to see available templates.`,
      1,
    );
  }
  const isBundledTemplate = bundled !== undefined;
  const isBundledMonorepo = bundled?.monorepo === true;
  const isDirectScaffoldTemplate = isBuiltinTemplate || isBundledTemplate;

  // Remote templates (e.g., @tanstack/cli, custom templates) run their own
  // interactive CLI, so verbose mode is needed to show their output.
  if (!isDirectScaffoldTemplate) {
    compactOutput = false;
  }

  if (targetDir && !isDirectScaffoldTemplate) {
    cancelAndExit(
      'The --directory option is only available for builtin and bundled @org templates',
      1,
    );
  }
  if (options.keepExisting && !isDirectScaffoldTemplate) {
    cancelAndExit(
      'The --keep-existing option is only available for builtin and bundled @org templates',
      1,
    );
  }
  if (options.keepExisting && isMonorepo) {
    cancelAndExit(
      'The --keep-existing option is not available when adding a package to an existing monorepo',
      1,
    );
  }
  if (selectedTemplateName === BuiltinTemplate.monorepo && isMonorepo) {
    promptLog.info(
      'You are already in a monorepo workspace.\nUse a different template or run this command outside the monorepo',
    );
    cancelAndExit('Cannot create a monorepo inside an existing monorepo', 1);
  }
  if (selectedTemplateName === BuiltinTemplate.generator && !isMonorepo) {
    promptLog.info(
      'The vite:generator template requires a monorepo workspace.\nRun this command inside a Vite+ monorepo, or create one first with `vp create vite:monorepo`',
    );
    cancelAndExit('Cannot create a generator outside a monorepo', 1);
  }
  if (isMonorepo && options.git !== undefined) {
    cancelAndExit(
      'The --git/--no-git options are not available when adding a package to an existing monorepo',
      1,
    );
  }

  if (isInSubdirectory && !compactOutput) {
    promptLog.info(`Detected monorepo root at ${accent(workspaceInfoOptional.rootDir)}`);
  }

  if (isMonorepo && options.interactive && !targetDir) {
    let parentDir: string | undefined;
    const hasParentDirs = workspaceInfoOptional.parentDirs.length > 0;

    if (hasParentDirs || isInSubdirectory) {
      const dirOptions: Array<{ label: string; value: string; hint: string }> =
        workspaceInfoOptional.parentDirs.map((dir) => ({
          label: `${dir}/`,
          value: dir,
          hint: '',
        }));

      if (shouldOfferCwdOption) {
        dirOptions.push({
          label: `${cwdRelativeToRoot}/ (current directory)`,
          value: cwdRelativeToRoot,
          hint: '',
        });
      }

      dirOptions.push({
        label: 'other directory',
        value: 'other',
        hint: 'Enter a custom target directory',
      });

      const defaultParentDir = shouldOfferCwdOption
        ? cwdRelativeToRoot
        : (inferParentDir(selectedTemplateName, workspaceInfoOptional, isLocalTemplate) ??
          workspaceInfoOptional.parentDirs[0]);

      const selected = await select({
        message: 'Where should the new package be added to the monorepo:',
        options: dirOptions,
        initialValue: defaultParentDir,
      });

      if (selected !== 'other') {
        parentDir = selected;
      }
    }

    if (!parentDir) {
      parentDir = await text({
        message: 'Where should the new package be added to the monorepo:',
        placeholder: 'e.g., packages/',
        validate: (value) => {
          return value ? formatTargetDir(value).error : 'Target directory is required';
        },
      });
    }

    selectedParentDir = parentDir;
  }
  if (isMonorepo && !options.interactive && !targetDir) {
    if (isInSubdirectory && !compactOutput) {
      promptLog.info(`Use ${accent('--directory')} to specify a different target location.`);
    }
    const inferredParentDir =
      inferParentDir(selectedTemplateName, workspaceInfoOptional, isLocalTemplate) ??
      workspaceInfoOptional.parentDirs[0];
    selectedParentDir = inferredParentDir;
  }

  const remoteRepoName = inferRemoteRepoName(selectedTemplateName);
  if (remoteRepoName) {
    if (hasExplicitTargetDir(selectedTemplateArgs)) {
      remoteTargetDir = selectedTemplateArgs[0];
    } else {
      const remoteTargetBaseDir = selectedParentDir
        ? path.join(workspaceInfoOptional.rootDir, selectedParentDir)
        : workspaceInfoOptional.rootDir;
      const defaultTargetDir = suggestAvailableTargetDir(remoteRepoName, remoteTargetBaseDir);
      if (defaultTargetDir !== remoteRepoName && options.interactive) {
        promptLog.info(
          `  Target directory "${remoteRepoName}" already exists. Suggested: ${accent(defaultTargetDir)}`,
        );
      }
      remoteTargetDir = await promptTargetDir(defaultTargetDir, options.interactive, {
        cwd: remoteTargetBaseDir,
      });
      selectedTemplateArgs = [remoteTargetDir, ...selectedTemplateArgs];
    }
  }

  if (isDirectScaffoldTemplate) {
    const entryName = bundled?.entryName ?? selectedTemplateName.split(':')[1];
    const fallbackName = `vite-plus-${entryName}`;
    const scope = workspaceInfoOptional.monorepoScope;

    if (!targetDir) {
      const defaultPackageName = getRandomProjectName({ scope, fallbackName });
      const selected = await promptPackageNameAndTargetDir(defaultPackageName, {
        interactive: options.interactive,
        allowCurrentDir: !isMonorepo,
      });
      packageName = selected.packageName;
      targetDir = selectedParentDir
        ? path.join(selectedParentDir, selected.targetDir).split(path.sep).join('/')
        : selected.targetDir;
    }

    if (targetDir === '.') {
      packageName = deriveDefaultPackageName(cwd, scope, fallbackName);
      if (isMonorepo) {
        if (!cwdRelativeToRoot) {
          // At monorepo root: scaffolding here would overwrite the entire workspace
          cancelAndExit(
            'Cannot scaffold into the monorepo root directory. Use --directory to specify a target directory',
            1,
          );
        }
        // Check if cwd is inside an existing workspace package
        const enclosingPackage = workspaceInfoOptional.packages.find(
          (pkg) => cwdRelativeToRoot === pkg.path || cwdRelativeToRoot.startsWith(`${pkg.path}/`),
        );
        if (enclosingPackage) {
          cancelAndExit(
            `Cannot scaffold inside existing package "${enclosingPackage.name}" (${enclosingPackage.path}). Use --directory to specify a different location`,
            1,
          );
        }
        // Resolve '.' to the path relative to rootDir
        // so that scaffolding happens in cwd, not at the workspace root
        targetDir = cwdRelativeToRoot;
      }
      promptLog.info(`Using package name: ${accent(packageName)}`);
    }
  }

  // The installer applies VP_PACKAGE_MANAGER before project pins or the create CLI flag.
  const packageManagerOverride = getPackageManagerOverride();
  // Otherwise: existing monorepo > CLI flag > ambient detection > launcher > prompt/default.
  const requestedPackageManager = options.packageManager;
  const detectedPackageManager = workspaceInfoOptional.packageManager;
  const preferredPackageManager = isMonorepo
    ? (detectedPackageManager ?? requestedPackageManager)
    : (requestedPackageManager ?? detectedPackageManager);
  const launcherPackageManager = detectLauncherPackageManager();
  const chosenPackageManager =
    (isPackageManager(packageManagerOverride?.name) ? packageManagerOverride.name : undefined) ??
    preferredPackageManager ??
    launcherPackageManager;
  // Only the non-interactive default is Vite+'s own choice, so only it may become npm when pnpm is unavailable.
  const isDefaultPackageManager = chosenPackageManager === undefined && !options.interactive;
  const selectedPackageManager =
    chosenPackageManager ??
    (await selectPackageManager(options.interactive, compactOutput, workspaceInfoOptional.rootDir));
  const shouldSilencePackageManagerInstallLog =
    compactOutput || (isMonorepo && workspaceInfoOptional.packageManager !== undefined);
  // ensure the package manager is installed by vite-plus
  let workspaceInfo = await withDownloadedPackageManager(
    workspaceInfoOptional,
    selectedPackageManager,
    packageManagerOverride,
    {
      interactive: options.interactive,
      silent: shouldSilencePackageManagerInstallLog,
      fallbackToNpm: isDefaultPackageManager,
    },
  );
  // A template can select another package manager for a new project, so read
  // `workspaceInfo` after the template ran.
  const adoptProjectPackageManager = async (projectPath: string) => {
    workspaceInfo = await withProjectPackageManager(workspaceInfo, projectPath, {
      interactive: options.interactive,
      silent: shouldSilencePackageManagerInstallLog,
      isDefault: isDefaultPackageManager,
    });
  };
  const pinPackageManager = (projectPath: string) =>
    setPackageManager(projectPath, {
      name: workspaceInfo.packageManager,
      version: workspaceInfo.packageManagerPinVersion ?? workspaceInfo.packageManagerVersion,
    });
  const getBaseInstallOptions = () => ({
    silent: compactOutput,
    packageManager: workspaceInfo.packageManager,
    packageManagerOverride: workspaceInfo.packageManagerOverride,
  });
  const getSummaryCommands = () => {
    const { packageManager } = workspaceInfo;
    // Only the global CLI puts `vp` on PATH; launches through a package manager reach it through the project's package manager.
    const viaLauncher = (command: string) =>
      launcherPackageManager ? formatLocalVpCommand(packageManager, command) : command;
    return {
      runCommand: viaLauncher('vp run'),
      // `vp create` skips the format step after a failed install, so the summary suggests both commands.
      // A launch through a package manager has no local `vp` until that package manager installs it.
      installCommand: launcherPackageManager ? `${packageManager} install` : 'vp install',
      formatCommand: viaLauncher('vp fmt'),
    };
  };

  const shouldConfigureEditors = shouldConfigureEditorsForCreate({
    editor: options.editor,
    isMonorepo,
  });

  // Agent, editor, git and hook choices. Direct scaffolds ask up front. A
  // `create-xxx` CLI asks after it ran (`generatedProjectPath`), so its own
  // prompts come first and the answers reflect the files it generated.
  let shouldSetupGit = false;
  const resolveProjectSetup = async (generatedProjectPath?: string) => {
    const agentInstructionsRoot =
      generatedProjectPath && !isMonorepo ? generatedProjectPath : workspaceInfoOptional.rootDir;
    const existingAgentTargetPaths =
      options.agent !== undefined || !options.interactive
        ? undefined
        : detectExistingAgentTargetPaths(agentInstructionsRoot);
    if (existingAgentTargetPaths !== undefined) {
      selectedAgentTargetPaths = existingAgentTargetPaths;
    } else {
      const agentSelection = await selectAgentTargets({
        interactive: options.interactive,
        agent: options.agent,
      });
      selectedAgentTargetPaths = agentSelection.targetPaths;
      shouldWriteCopilotSetupWorkflow = agentSelection.selectedAgents.some(
        (agent) => agent.id === COPILOT_AGENT_ID,
      );
    }

    if (shouldConfigureEditors) {
      const existingEditors =
        options.editor || !options.interactive
          ? undefined
          : detectExistingEditors(generatedProjectPath ?? workspaceInfoOptional.rootDir);
      selectedEditors =
        existingEditors ??
        (await selectEditors({
          interactive: options.interactive,
          editor: options.editor,
        }));
    }

    // A `create-xxx` CLI may have initialized the repository itself.
    const hasGitRepository =
      generatedProjectPath !== undefined && fs.existsSync(path.join(generatedProjectPath, '.git'));
    shouldSetupGit = !hasGitRepository && (await resolveGitInit(options, isMonorepo));
    if (
      !isMonorepo &&
      (!options.interactive || hasGitRepository || shouldSetupGit || options.hooks === true)
    ) {
      shouldSetupHooks = await promptGitHooks(options);
    }
  };

  if (isDirectScaffoldTemplate) {
    await resolveProjectSetup();
  }

  const createProgress =
    options.interactive && compactOutput ? spinner({ indicator: 'timer' }) : undefined;
  let createProgressStarted = false;
  let createProgressMessage = 'Scaffolding project';
  const updateCreateProgress = (message: string) => {
    createProgressMessage = message;
    if (!createProgress) {
      return;
    }
    if (createProgressStarted) {
      createProgress.message(message);
      return;
    }
    createProgress.start(message);
    createProgressStarted = true;
  };
  const clearCreateProgress = () => {
    if (createProgress && createProgressStarted) {
      createProgress.clear();
      createProgressStarted = false;
    }
  };
  const failCreateProgress = (message: string) => {
    if (createProgress && createProgressStarted) {
      createProgress.error(message);
      createProgressStarted = false;
    }
  };
  const pauseCreateProgress = () => {
    if (createProgress && createProgressStarted) {
      createProgress.pause();
      createProgressStarted = false;
    }
  };
  const resumeCreateProgress = () => {
    if (createProgress && !createProgressStarted) {
      createProgress.resume(createProgressMessage);
      createProgressStarted = true;
    }
  };

  // After a successful install, surface gated build scripts (native builds like
  // better-sqlite3 the template added as a direct dependency, or builds a
  // third-party template approved in its discarded standalone pnpm config) that
  // the package manager blocked, and let the user approve them. `projectPath` is
  // the created package whose direct deps decide what is worth prompting for;
  // `installCwd` is where the package manager (and `node_modules`) lives.
  // Gated builds reported by the ESLint/Prettier migration pre-install. yarn
  // only emits YN0004 on the first install, so the later main install won't
  // re-report them; carry them forward so detection still sees them.
  let migratePendingBuilds: Array<string> = [];
  // Whether the Prettier config of the template became `fmt` settings.
  let prettierMigrated = false;

  const handleIgnoredBuilds = (
    projectPath: string,
    installCwd: string,
    summary: CommandRunSummary | undefined,
    templateBuildPolicy?: TemplateBuildPolicy,
  ) =>
    approveInstallBuilds({
      summary,
      extraBuilds: migratePendingBuilds,
      templateBuildPolicy,
      cwd: installCwd,
      projectDir: projectPath,
      packageManager: workspaceInfo.packageManager,
      packageManagerVersion: workspaceInfo.downloadPackageManager.version,
      interactive: options.interactive,
      autoApprove: options.approveBuilds === true,
      silent: compactOutput,
      wrapPrompt: async (approve) => {
        pauseCreateProgress();
        const approved = await approve();
        resumeCreateProgress();
        return approved;
      },
    });

  // Outside an existing monorepo, builtin and bundled templates can be
  // scaffolded around the files of a non-empty directory. The template and
  // every step that edits its files run in a staging area outside the target,
  // and the result is then copied in without replacing a file. The migration
  // steps therefore never see the existing files.
  const checkScaffoldDir = async (dir: string) => {
    pauseCreateProgress();
    const keepExisting = await checkProjectDirExists(
      path.join(workspaceInfo.rootDir, dir),
      options.interactive,
      { canKeepExisting: !isMonorepo, keepExisting: options.keepExisting },
    );
    resumeCreateProgress();
    return keepExisting;
  };

  const scaffoldTarget = async (
    dir: string,
    keepExisting: boolean,
    scaffold: (workspace: WorkspaceInfo, dir: string) => Promise<ExecutionWithProjectDir>,
  ): Promise<{ result: ExecutionWithProjectDir; staging?: StagingArea }> => {
    if (!keepExisting) {
      return { result: await scaffold(workspaceInfo, dir) };
    }
    const targetPath = path.join(workspaceInfo.rootDir, dir);
    // The default ignore rules come with the Git setup that the user selected,
    // also when the target is already in a repository.
    const addDefaultIgnoreRules = shouldSetupGit;
    // An existing repository keeps its Git setup. Vite+ does not nest a new
    // repository in it, and a non-interactive run sets up hooks only with
    // `--hooks`, because Vite+ hooks replace the hooks in `.git/hooks`.
    if (findGitRoot(targetPath)) {
      shouldSetupGit = false;
      if (shouldSetupHooks && !options.interactive && options.hooks !== true) {
        shouldSetupHooks = false;
        pauseCreateProgress();
        promptLog.info(
          'Skipped Git hooks setup in the existing repository. Pass --hooks to set them up',
        );
        resumeCreateProgress();
      }
    }
    const staging = createStagingArea(targetPath);
    const stagingDir = relativeStagingDir(workspaceInfo.rootDir, staging.projectPath);
    // Without a relative path, the template runs from the staging area itself.
    const scaffoldWorkspace =
      stagingDir === undefined
        ? { ...workspaceInfo, rootDir: path.dirname(staging.projectPath) }
        : workspaceInfo;
    const result = await scaffold(
      scaffoldWorkspace,
      stagingDir ?? path.basename(staging.projectPath),
    );
    // executeMonorepoTemplate records the scope on the workspace that it gets.
    workspaceInfo.monorepoScope = scaffoldWorkspace.monorepoScope;
    // The template failed, or the user canceled it.
    if (!result.projectDir) {
      return { result };
    }
    // The copy appends the rules that an existing `.gitignore` does not have.
    if (addDefaultIgnoreRules) {
      ensureDefaultGitignoreEntries(staging.projectPath);
    }
    // The project is copied into the target, so the target is the project directory.
    return { result: { ...result, projectDir: dir }, staging };
  };

  // Hooks setup adds its config to `vite.config.*` and moves lint-staged rules there,
  // so it must not edit or delete a kept user file.
  const canSetUpHooks = (projectPath: string, merged: MergeResult | undefined) => {
    const keptConfig =
      merged &&
      (findKeptViteConfig(projectPath, merged) ?? findKeptLintStagedConfig(projectPath, merged));
    if (keptConfig) {
      pauseCreateProgress();
      promptLog.warn(`Skipped Git hooks setup to leave the existing ${keptConfig} unchanged`);
      resumeCreateProgress();
      return false;
    }
    return true;
  };

  // Without hook setup, a scaffold around existing files keeps lifecycle scripts
  // such as `prepare: vp config` from taking over the Git hooks of the target.
  const getInstallOptions = (merged: MergeResult | undefined, hooksSetUp: boolean) =>
    merged && !hooksSetUp
      ? { ...getBaseInstallOptions(), skipLifecycleSetup: true }
      : getBaseInstallOptions();

  // `vp fmt` loads `vite.config.ts`, and that file imports packages from `node_modules`.
  // After a failed install the import fails too, so skip the format step and let the
  // summary report the install as the one cause.
  // An empty `paths` list also skips the step: without paths, `vp fmt` formats the full directory.
  const formatProject = async (
    cwd: string,
    install: CommandRunSummary | undefined,
    packages: ReadonlyArray<{ path: string }>,
    paths?: Array<string>,
  ): Promise<CommandRunSummary | undefined> => {
    if (
      install?.status === 'failed' ||
      paths?.length === 0 ||
      keepsOxfmt({ rootDir: cwd, packages })
    ) {
      return undefined;
    }
    updateCreateProgress('Formatting code');
    return runViteFmt(cwd, options.interactive, paths, { silent: compactOutput });
  };

  // Establish the destination's intended Git root before hook preflight.
  // Otherwise a project scaffolded inside another repository is mistaken for
  // a subdirectory project and its staged workflow is left half-set-up.
  const setUpRepository = async (projectPath: string, staged: boolean) => {
    if (!shouldSetupGit) {
      return;
    }
    updateCreateProgress('Initializing git repository');
    gitInitialized = await initGitRepository(projectPath);
    // A staged project got the default ignore rules before the copy.
    if (gitInitialized && !staged) {
      ensureDefaultGitignoreEntries(projectPath);
    }
  };

  const writeAgentGuidance = async (agentInstructionsRoot: string) => {
    updateCreateProgress('Writing agent instructions');
    pauseCreateProgress();
    await writeAgentInstructions({
      projectRoot: agentInstructionsRoot,
      targetPaths: selectedAgentTargetPaths,
      interactive: options.interactive,
      silent: compactOutput,
    });
    if (shouldWriteCopilotSetupWorkflow) {
      await writeCopilotSetupWorkflow({
        projectRoot: getCopilotSetupRoot(agentInstructionsRoot, isMonorepo),
        silent: compactOutput,
      });
    }
    resumeCreateProgress();
  };

  // A staged project gets its editor configs before the copy, so the copy
  // keeps the editor files that the target already has.
  const writeEditorSetup = async (projectRoot: string, interactive: boolean) => {
    if (!shouldConfigureEditors) {
      return;
    }
    updateCreateProgress('Writing editor configs');
    pauseCreateProgress();
    await writeEditorConfigs({
      projectRoot,
      editorId: selectedEditors,
      interactive,
      silent: compactOutput,
      packageManager: workspaceInfo.packageManager,
    });
    resumeCreateProgress();
  };

  // After a copy, only the VS Code config files that the copy created become trackable.
  const trackVsCodeConfigs = (projectRoot: string, merged?: MergeResult) => {
    if (selectedEditors?.includes('vscode')) {
      ensureGitignoreVsCodeEditorConfigs(projectRoot, merged?.written);
    }
  };

  // The last steps of a new project: a staged project is copied into the
  // target first, then the target gets its hooks, install, and formatting.
  const finishProject = async (
    staging: StagingArea | undefined,
    fullPath: string,
    {
      isNewPin,
      templateNode,
      hookPackages,
      packages = hookPackages,
      userScripts,
    }: {
      /** Whether `vp create` declared the package manager, not the template. */
      isNewPin: boolean;
      templateNode?: ProjectNode;
      /** Workspace packages whose hook setup can prevent the setup at the root. */
      hookPackages?: Array<WorkspacePackage>;
      packages?: Array<WorkspacePackage>;
      /** The scripts of an existing project before a `create-xxx` CLI changed it. */
      userScripts?: Record<string, string>;
    },
  ) => {
    let merged: MergeResult | undefined;
    if (staging) {
      await writeEditorSetup(staging.projectPath, false);
      updateCreateProgress('Copying project files');
      merged = mergeIntoTarget(staging.projectPath, fullPath);
      staging.remove();
      pauseCreateProgress();
      reportMergedProject(merged);
      resumeCreateProgress();
      await setUpRepository(fullPath, true);
      await writeAgentGuidance(fullPath);
      trackVsCodeConfigs(fullPath, merged);
    }
    // Only now, because the target can already have a version file that selects another Node.js.
    const projectNode = await setUpProjectNode(workspaceInfo, fullPath, isNewPin);
    const node = templateNode ?? projectNode;
    // Setup can also find a hook tool of the target and skip.
    const hooksSetUp =
      shouldSetupHooks &&
      canSetUpHooks(fullPath, merged) &&
      installGitHooks(
        fullPath,
        compactOutput,
        undefined,
        workspaceInfo,
        hookPackages,
        prettierMigrated,
      );
    if (!hooksSetUp && !merged) {
      keepRepositoryHooks(fullPath, { packages, userScripts });
    }
    // `skipLifecycleSetup` covers only the install below. The user owns a kept manifest.
    if (!hooksSetUp && merged) {
      const { written } = merged;
      for (const dir of ['', ...(packages ?? []).map((pkg) => pkg.path)]) {
        const manifest = path.posix.join(dir, 'package.json');
        if (written.some((entry) => manifest === entry || manifest.startsWith(`${entry}/`))) {
          disableLifecycleHooksSetup(path.join(fullPath, dir));
        }
      }
    }
    updateCreateProgress('Installing dependencies');
    const installSummary = await runViteInstall(
      fullPath,
      options.interactive,
      installArgs,
      getInstallOptions(merged, hooksSetUp),
    );
    if (node && !node.undeclared && installSummary.status !== 'skipped') {
      // The install ran on the version that the project declares, also when it failed.
      node.version = (await readProjectNodeVersion(fullPath)) ?? node.version;
    }
    await handleIgnoredBuilds(fullPath, fullPath, installSummary);
    if (shouldGenerateRoutes) {
      await generateTanStackRoutes(workspaceInfo, fullPath, installSummary.status);
    }
    // A scaffold around existing files formats only the files that it added.
    const formatPaths = merged?.written;
    const fmtSummary = await formatProject(fullPath, installSummary, packages ?? [], formatPaths);
    return { node, installSummary, fmtSummary, formatPaths };
  };

  // Their migration needs an install first, which a staging area does not get.
  const refuseStagedLintFmtTools = () => {
    failCreateProgress('Scaffolding failed');
    cancelAndExit(
      'Scaffolding around existing files does not support templates that ship ESLint, Prettier, or tsup',
      1,
    );
  };

  updateCreateProgress('Scaffolding project');

  // Discover template
  let templateInfo: ReturnType<typeof discoverTemplate>;
  try {
    templateInfo = discoverTemplate(
      selectedTemplateName,
      selectedTemplateArgs,
      workspaceInfo,
      options.interactive,
      bundled?.bundledLocalPath,
      skipShorthandExpansion,
      isLocalTemplate,
    );
  } catch (error) {
    promptLog.error(errorMessage(error));
    cancelAndExit('Failed to generate code', 1);
  }
  const shouldGenerateRoutes = shouldGenerateTanStackRoutes(templateInfo);
  [templateInfo.requestedDir] = selectedTemplateArgs;

  if (selectedParentDir) {
    templateInfo.parentDir = selectedParentDir;
  }

  // only for builtin templates
  if (targetDir) {
    // reset auto detect parent directory
    templateInfo.parentDir = undefined;
  }

  if (remoteTargetDir) {
    const projectDir = templateInfo.parentDir
      ? path.join(templateInfo.parentDir, remoteTargetDir)
      : remoteTargetDir;
    pauseCreateProgress();
    await checkProjectDirExists(path.join(workspaceInfo.rootDir, projectDir), options.interactive);
    resumeCreateProgress();
  }

  // #endregion

  // #region Handle monorepo template
  if (templateInfo.command === BuiltinTemplate.monorepo || isBundledMonorepo) {
    updateCreateProgress('Creating monorepo');
    const keepExisting = await checkScaffoldDir(targetDir);
    const { result, staging } = await scaffoldTarget(targetDir, keepExisting, (workspace, dir) =>
      isBundledMonorepo
        ? executeBundledTemplate(workspace, {
            ...templateInfo,
            packageName,
            targetDir: dir,
          })
        : executeMonorepoTemplate(
            workspace,
            { ...templateInfo, packageName, targetDir: dir },
            { silent: compactOutput },
          ),
    );
    const { projectDir } = result;
    if (result.exitCode !== 0 || !projectDir) {
      failCreateProgress('Scaffolding failed');
      cancelAndExit(`Failed to create monorepo, exit code: ${result.exitCode}`, result.exitCode);
    }

    // rewrite monorepo to add vite-plus dependencies
    const fullPath = path.join(workspaceInfo.rootDir, projectDir);
    // A staged monorepo is set up in the staging area, then copied into fullPath.
    const workPath = staging?.projectPath ?? fullPath;
    await adoptProjectPackageManager(workPath);
    const scaffoldedWorkspace = await detectWorkspace(workPath);
    workspaceInfo.isMonorepo = true;
    workspaceInfo.workspacePatterns = scaffoldedWorkspace.workspacePatterns;
    workspaceInfo.parentDirs = scaffoldedWorkspace.parentDirs;
    workspaceInfo.packages = scaffoldedWorkspace.packages;
    if (staging && shipsLintFmtTools(workPath, scaffoldedWorkspace.packages)) {
      refuseStagedLintFmtTools();
    }
    if (!staging) {
      await setUpRepository(fullPath, false);
      await writeAgentGuidance(fullPath);
      await writeEditorSetup(fullPath, options.interactive);
      trackVsCodeConfigs(fullPath);
    }
    workspaceInfo.rootDir = workPath;
    updateCreateProgress('Integrating monorepo');
    // Hooks are set up on the real target after the copy, which also migrates
    // any lint-staged config of the template.
    const skipStagedMigration =
      staging !== undefined ||
      shouldSkipStagedMigrationForHooks(
        workPath,
        shouldSetupHooks,
        workspaceInfo.packageManager,
        workspaceInfo.packages,
      );
    rewriteMonorepo(workspaceInfo, skipStagedMigration, compactOutput);
    const isNewPin = pinPackageManager(workPath);
    if (bundled?.monorepo) {
      // Wire `create.defaultTemplate: '<scope>'` into the new workspace's
      // vite.config.ts so a bare `vp create` from inside it opens the
      // same org's picker. Only triggers when the user just scaffolded
      // from `vp create @scope:<entry>` — for builtin `vite:monorepo`,
      // even a scoped package name doesn't imply the user wants that
      // scope as their template default.
      injectCreateDefaultTemplate(workPath, bundled.scope, compactOutput);
    }
    workspaceInfo.rootDir = fullPath;
    const finished = await finishProject(staging, fullPath, {
      isNewPin,
      hookPackages: workspaceInfo.packages,
    });
    clearCreateProgress();
    showCreateSummary({
      description: describeScaffold(selectedTemplateName, selectedTemplateArgs),
      gitInitialized,
      ...finished,
      ...getSummaryCommands(),
      packageManager: workspaceInfo.packageManager,
      packageManagerVersion: workspaceInfo.downloadPackageManager.version,
      projectDir,
    });
    return;
  }
  // #endregion

  // #region Handle single project template

  let result: ExecutionWithProjectDir;
  let staging: StagingArea | undefined;
  const existingProjects = new Map<string, ExistingProject>();
  if (templateInfo.type === TemplateType.bundled) {
    const keepExisting = await checkScaffoldDir(targetDir);
    updateCreateProgress('Copying template files');
    ({ result, staging } = await scaffoldTarget(targetDir, keepExisting, (workspace, dir) =>
      executeBundledTemplate(workspace, {
        ...templateInfo,
        packageName,
        targetDir: dir,
      }),
    ));
  } else if (templateInfo.type === TemplateType.builtin) {
    const keepExisting = await checkScaffoldDir(targetDir);
    updateCreateProgress('Generating project');
    // create-vite asks for a framework unless the command names a template.
    const selectsFramework =
      templateInfo.command === BuiltinTemplate.application &&
      options.interactive &&
      !getTemplateOption(selectedTemplateArgs);
    // The generator prompts for a description before writing files.
    const hasPrompts = selectsFramework || templateInfo.command === BuiltinTemplate.generator;
    if (hasPrompts) {
      pauseCreateProgress();
    }
    ({ result, staging } = await scaffoldTarget(targetDir, keepExisting, (workspace, dir) =>
      executeBuiltinTemplate(
        workspace,
        {
          ...templateInfo,
          packageName,
          targetDir: dir,
        },
        { silent: compactOutput && !selectsFramework },
      ),
    ));
    if (hasPrompts) {
      resumeCreateProgress();
    }
  } else {
    updateCreateProgress('Generating project');
    // A `create-xxx` CLI can also add files to an existing project.
    const templateCwd = path.join(workspaceInfo.rootDir, templateInfo.parentDir ?? '');
    const possibleDirs = [
      templateCwd,
      ...selectedTemplateArgs.map((arg) => path.resolve(templateCwd, arg)),
      ...workspaceInfo.packages.map((pkg) => path.join(workspaceInfo.rootDir, pkg.path)),
    ];
    for (const dir of new Set(possibleDirs)) {
      const project = readExistingProject(dir);
      if (project) {
        existingProjects.set(dir, project);
      }
    }
    // Hook setup comes later, so an install by the CLI must not replace the repository hooks.
    if (possibleDirs.some((dir) => findGitRoot(dir))) {
      templateInfo.envs[SKIP_LIFECYCLE_CONFIG_ENV] = '1';
    }
    result = await executeRemoteTemplate(workspaceInfo, templateInfo, { silent: compactOutput });
  }

  if (result.exitCode !== 0) {
    failCreateProgress('Scaffolding failed');
    process.exit(result.exitCode);
  }
  const projectDir =
    result.projectDir ??
    (result.replacedDirs &&
      (await selectReplacedPackage(result.replacedDirs, options.interactive)));
  if (!projectDir) {
    clearCreateProgress();
    process.exit(0);
  }

  const fullPath = path.join(workspaceInfo.rootDir, projectDir);
  const existingProject = existingProjects.get(fullPath);
  const userScripts =
    existingProject && !isProjectReplaced(fullPath, existingProject)
      ? existingProject.scripts
      : undefined;
  // A staged project is set up in the staging area, then copied into fullPath.
  const workPath = staging?.projectPath ?? fullPath;
  // A package in an existing monorepo uses the package manager of the monorepo.
  if (!isMonorepo) {
    await adoptProjectPackageManager(workPath);
  }
  if (!isDirectScaffoldTemplate) {
    await resolveProjectSetup(fullPath);
  }

  if (!staging) {
    await writeAgentGuidance(isMonorepo ? workspaceInfo.rootDir : fullPath);
    // Editor configs a `create-xxx` CLI generated are merged without asking per file.
    await writeEditorSetup(fullPath, options.interactive && isDirectScaffoldTemplate);
    trackVsCodeConfigs(fullPath);
  }

  // create-vite's `vanilla-ts` tsconfig includes only `src`, which leaves the
  // `vite.config.ts` Vite+ adds, tests and scripts outside every tsconfig program.
  const isApplicationTemplate = selectedTemplateName === BuiltinTemplate.application;

  // A `create-xxx` CLI that already generates a Vite+ project made its own
  // toolchain choices (e.g. keeping ESLint), so skip migration like `vp migrate`
  // does for Vite+ projects. Monorepo packages still need the rewrite to align
  // with the workspace catalog.
  const packageJsonPath = path.join(fullPath, 'package.json');
  const isVitePlusTemplate =
    !isMonorepo &&
    templateInfo.type === TemplateType.remote &&
    !isForceOverrideMode() &&
    fs.existsSync(packageJsonPath) &&
    hasVitePlusDependency(readJsonFile(packageJsonPath));

  // The migrate-before-rewrite reorder is only needed when the template
  // actually ships ESLint or Prettier (e.g. `create-vite --template
  // react-ts`). Builtin templates (vite:library, vite:application,
  // vite:monorepo) don't — their package.json already references vite-plus
  // and relies on `rewrite*Project` to add tarball overrides BEFORE the
  // first install, so install-first would break CI's local-tarball resolve.
  const shouldMigrateLintFmtTools = !isVitePlusTemplate && shipsLintFmtTools(workPath);
  if (staging && shouldMigrateLintFmtTools) {
    refuseStagedLintFmtTools();
  }

  let { node } = result;
  let isNewPin = false;
  let installSummary: CommandRunSummary | undefined;
  let fmtSummary: CommandRunSummary | undefined;
  // For the retry of a failed install: the format targets when they are not the full
  // directory, and the directory when the install did not run in the project directory.
  let formatPaths: Array<string> | undefined;
  let installDir: string | undefined;

  // For templates that ship ESLint/Prettier, install template deps first so
  // `@oxlint/migrate` can resolve eslint.config.js's plugin imports, then
  // migrate before the vite-plus rewrite so the generated .oxlintrc/.oxfmtrc
  // get merged into vite.config.ts — matching `vp migrate`. Pin the
  // packageManager field (vp_pm_cli defaults to pnpm in CI/non-TTY when no
  // signal is present) and force yarn's classic node_modules layout
  // (Plug'n'Play zip entries break @oxlint/migrate's fileURLToPath resolution).
  const installAndMigrate = async (installCwd: string) => {
    isNewPin ||= pinPackageManager(fullPath);
    if (!isMonorepo) {
      const projectNode = await setUpProjectNode(workspaceInfo, fullPath, isNewPin);
      node ??= projectNode;
    }
    if (workspaceInfo.packageManager === PackageManager.yarn) {
      const yarnrcPath = path.join(fullPath, '.yarnrc.yml');
      if (!fs.existsSync(yarnrcPath)) {
        fs.writeFileSync(yarnrcPath, 'nodeLinker: node-modules\n');
      }
    }
    updateCreateProgress('Installing dependencies');
    installSummary = await runViteInstall(
      installCwd,
      options.interactive,
      installArgs,
      getBaseInstallOptions(),
    );
    if (installSummary.status !== 'installed') {
      return;
    }
    // Remember any gated builds this pre-install reported; yarn won't repeat the
    // YN0004 warning on the main install, so handleIgnoredBuilds needs them.
    if (installSummary.pendingBuilds && installSummary.pendingBuilds.length > 0) {
      migratePendingBuilds = installSummary.pendingBuilds;
    }
    updateCreateProgress('Migrating lint, format & pack tools');
    pauseCreateProgress();
    const eslintMigrated = await promptEslintMigration(fullPath, /* interactive */ false);
    prettierMigrated = await promptPrettierMigration(
      fullPath,
      /* interactive */ false,
      undefined,
      eslintMigrated,
    );
    await promptTsupMigration(fullPath, /* interactive */ false, workspaceInfo.packageManager);
    resumeCreateProgress();
  };

  if (isMonorepo) {
    if (!compactOutput) {
      promptLog.step('Monorepo integration...');
    }

    // The package list predates scaffolding, so an overwritten target can still appear in it.
    const projectPackagePath = path
      .relative(workspaceInfo.rootDir, fullPath)
      .split(path.sep)
      .join('/');
    const otherPackages = workspaceInfo.packages.filter((pkg) => pkg.path !== projectPackagePath);
    const yarnClassic = options.interactive && isYarnClassicWorkspace(workspaceInfo);
    const versionlessPackages = yarnClassic ? otherPackages.filter((pkg) => !pkg.version) : [];
    const dependencyCandidates = otherPackages.filter((pkg) => !yarnClassic || pkg.version);
    if (versionlessPackages.length > 0) {
      pauseCreateProgress();
      promptLog.info(
        `Yarn Classic links a workspace package only when it has a version, so these cannot be added as dependencies: ${versionlessPackages.map((pkg) => accent(pkg.name)).join(', ')}`,
      );
      resumeCreateProgress();
    }
    if (options.interactive && dependencyCandidates.length > 0) {
      pauseCreateProgress();
      const selectedDepTypes = await multiselect({
        testId: 'dependency-types',
        message: `Add workspace dependencies to ${accent(projectDir)}?`,
        options: [
          { value: DependencyType.dependencies },
          { value: DependencyType.devDependencies },
          { value: DependencyType.peerDependencies },
          { value: DependencyType.optionalDependencies },
        ],
        required: false,
      });

      // Cancelling a later prompt should leave earlier selections out of package.json too.
      const dependencies = new Map<DependencyType, Array<string>>();
      for (const type of selectedDepTypes) {
        const selected = await multiselect({
          testId: 'workspace-dependencies',
          message: `Which packages should be added as ${type} to ${success(projectDir)}?`,
          options: dependencyCandidates.map((pkg) => ({
            value: pkg.name,
            label: pkg.path,
          })),
          required: false,
        });
        if (selected.length > 0) {
          dependencies.set(type, selected);
        }
      }
      for (const [type, selected] of dependencies) {
        // FIXME: should use `vp add` command instead
        updatePackageJsonWithDeps(workspaceInfo, projectDir, selected, type);
      }
      resumeCreateProgress();
    }

    const getChangedWorkspaceFiles = trackWorkspaceFiles(workspaceInfo.rootDir);
    updateWorkspaceConfig(projectDir, workspaceInfo);

    // Register only after the workspace includes the generator. Cancelling an
    // earlier prompt can leave its files outside the workspace patterns.
    if (selectedTemplateName === BuiltinTemplate.generator) {
      updateCreateProgress('Registering generator');
      pauseCreateProgress();
      // A relative path still works if the package is renamed.
      const generatorTemplatePath = `./${projectDir.split(path.sep).join('/')}`;
      let generatorName = packageName;
      try {
        // A registration failure should leave the scaffold and existing config intact.
        const generatorPkg = readJsonFile(path.join(fullPath, 'package.json')) as {
          name?: string;
          description?: string;
        };
        generatorName = generatorPkg.name ?? packageName;
        if (generatorName) {
          updatedRootConfig = await registerLocalTemplate(
            workspaceInfo.rootDir,
            {
              name: generatorName,
              description: generatorPkg.description || `Run the ${generatorName} generator`,
              template: generatorTemplatePath,
            },
            compactOutput,
          );
        }
      } catch (error) {
        promptLog.warn(
          `Could not register the generator in create.templates (${errorMessage(error)}).\n` +
            `Add it by hand: { name: '${generatorName || path.basename(projectDir)}', template: '${generatorTemplatePath}' }`,
        );
      }
      resumeCreateProgress();
    }

    let templateBuildPolicy: TemplateBuildPolicy | undefined;
    if (
      !isDirectScaffoldTemplate &&
      workspaceInfo.packageManager === PackageManager.pnpm &&
      projectDir !== '.'
    ) {
      templateBuildPolicy = removeStandalonePnpmConfig(workspaceInfo.rootDir, projectDir);
    }
    keepRepositoryHooks(fullPath, { userScripts });
    if (shouldMigrateLintFmtTools) {
      await installAndMigrate(workspaceInfo.rootDir);
    }
    updateCreateProgress('Integrating into monorepo');
    const { rootDir, packageManager, packageManagerVersion: resolvedVersion } = workspaceInfo;
    const skipStagedMigration = shouldSkipStagedMigrationForHooks(
      fullPath,
      shouldSetupHooks,
      packageManager,
    );
    const supportCatalog = workspaceSupportsCatalog(rootDir, packageManager, resolvedVersion);
    const workspacePatterns = [...workspaceInfo.workspacePatterns, projectDir];
    rewriteMonorepoProject(fullPath, packageManager, {
      packageManagerVersion: workspaceInfo.downloadPackageManager.version,
      skipStagedMigration,
      silent: compactOutput,
      catalogDependencyResolver: createCatalogDependencyResolver(
        rootDir,
        packageManager,
        resolvedVersion,
      ),
      workspaceContext: {
        rootDir,
        packages: discoverWorkspacePackages(workspacePatterns, rootDir),
      },
      supportCatalog,
    });
    updatedRootConfig =
      ignoreTanStackRouteTrees(
        { rootDir, workspacePatterns },
        collectProjectDependencyNames(fullPath),
        compactOutput,
      ) ?? updatedRootConfig;
    if (isApplicationTemplate) {
      widenTsconfigInclude(fullPath);
    }
    if (supportCatalog) {
      ensureCreateCatalogEntries(rootDir, fullPath, packageManager, resolvedVersion);
    }
    for (const framework of detectFramework(fullPath)) {
      if (!hasFrameworkShim(fullPath, framework)) {
        addFrameworkShim(fullPath, framework);
      }
    }
    updateCreateProgress('Installing dependencies');
    installSummary = await runViteInstall(
      rootDir,
      options.interactive,
      installArgs,
      getBaseInstallOptions(),
    );
    await handleIgnoredBuilds(fullPath, rootDir, installSummary, templateBuildPolicy);
    if (shouldGenerateRoutes) {
      await generateTanStackRoutes(workspaceInfo, fullPath, installSummary.status);
    }
    formatPaths = [projectDir, ...(await getChangedWorkspaceFiles())];
    // Generator registration and route tree ignores can also change the root config.
    if (updatedRootConfig) {
      formatPaths.push(path.relative(rootDir, updatedRootConfig));
    }
    fmtSummary = await formatProject(rootDir, installSummary, [{ path: projectDir }], formatPaths);
    // The install and the format step ran from the workspace root, so a retry must too.
    installDir = displayRelative(rootDir, cwd);
    // No git setup here: `resolveGitInit` always returns false inside an
    // existing monorepo (the package shares the monorepo's repository).
  } else {
    if (!staging) {
      await setUpRepository(fullPath, false);
    }
    const hookScripts = {
      packages: await findWorkspacePackages(workPath),
      userScripts,
    };
    if (shouldMigrateLintFmtTools) {
      // This install runs before `finishProject` sets up the hooks.
      if (!shouldSetupHooks || preflightGitHooksSetup(fullPath) !== null) {
        keepRepositoryHooks(fullPath, hookScripts);
      }
      await installAndMigrate(fullPath);
    }
    updateCreateProgress('Applying Vite+ project setup');
    if (!isVitePlusTemplate) {
      // Hooks are set up on the real target after the copy, which also
      // migrates any lint-staged config of the template.
      const skipStagedMigration =
        staging !== undefined ||
        shouldSkipStagedMigrationForHooks(workPath, shouldSetupHooks, workspaceInfo.packageManager);
      rewriteStandaloneProject(workPath, workspaceInfo, skipStagedMigration, compactOutput);
      if (isApplicationTemplate) {
        widenTsconfigInclude(workPath);
      }
    }
    isNewPin ||= pinPackageManager(workPath);
    for (const framework of detectFramework(workPath)) {
      if (!hasFrameworkShim(workPath, framework)) {
        addFrameworkShim(workPath, framework);
      }
    }
    ({ node, installSummary, fmtSummary, formatPaths } = await finishProject(staging, fullPath, {
      isNewPin,
      templateNode: node,
      ...hookScripts,
    }));
  }

  clearCreateProgress();
  showCreateSummary({
    description: describeScaffold(selectedTemplateName, selectedTemplateArgs),
    gitInitialized,
    installSummary,
    fmtSummary,
    formatPaths,
    installDir,
    ...getSummaryCommands(),
    node,
    packageManager: workspaceInfo.packageManager,
    packageManagerVersion: workspaceInfo.downloadPackageManager.version,
    projectDir,
  });
  // #endregion
}

const MAX_LISTED_PATHS = 10;

/** The workspace packages of a project, or none when the project is not a workspace root. */
async function findWorkspacePackages(projectPath: string): Promise<Array<WorkspacePackage>> {
  // Detection rejects an inexact package manager, which `VP_PACKAGE_MANAGER` can override.
  const workspace = await detectWorkspace(projectPath).catch(() => undefined);
  return workspace && path.relative(workspace.rootDir, projectPath) === ''
    ? workspace.packages
    : [];
}

/** Whether the project at `projectPath` or one of its `packages` depends on ESLint, Prettier, or tsup. */
function shipsLintFmtTools(projectPath: string, packages?: Array<WorkspacePackage>): boolean {
  return (
    detectEslintProject(projectPath, packages).hasDependency ||
    detectPrettierProject(projectPath, packages).hasDependency ||
    detectTsupProject(projectPath, packages).hasDependency
  );
}

function reportMergedProject(merged: MergeResult) {
  if (merged.skipped.length > 0) {
    const listed = merged.skipped.slice(0, MAX_LISTED_PATHS).join(', ');
    const more =
      merged.skipped.length > MAX_LISTED_PATHS
        ? `, and ${merged.skipped.length - MAX_LISTED_PATHS} more`
        : '';
    promptLog.info(`Kept existing files instead of the template versions: ${listed}${more}`);
  }
  for (const { kept, template } of merged.viteConfigs) {
    promptLog.warn(
      `Kept your ${kept}. The template's Vite config is saved as ${template}, which Vite does not load. Copy the settings that you need, then delete it`,
    );
  }
  for (const { path: gitignorePath, patterns } of merged.gitignorePatterns) {
    promptLog.info(
      `Added ${patterns.length} template ${patterns.length === 1 ? 'pattern' : 'patterns'} to ${gitignorePath}`,
    );
  }
}

async function showAvailableTemplates() {
  printHeader();
  log(listTemplatesMessage);
}

await main().catch((error: unknown) => {
  promptLog.error(errorMessage(error));
  console.error(error);
  cancelAndExit(`Failed to generate code: ${errorMessage(error)}`, 1);
});
