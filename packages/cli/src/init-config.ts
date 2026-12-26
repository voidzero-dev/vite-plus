import fs from 'node:fs';
import path from 'node:path';

import { configKeyOverride, hasConfigKey, mergeJsonConfig } from '../binding/index.js';
import { createDefaultVitePlusLintConfig } from './oxlint-plugin-config.ts';
import { fmt as resolveFmt } from './resolve-fmt.ts';
import { BASEURL_TSCONFIG_WARNING, VITE_PLUS_NAME } from './utils/constants.ts';
import { hasOwnKey } from './utils/object.ts';
import { warnMsg } from './utils/terminal.ts';
import { findViteConfig } from './utils/vite-config-lookup.ts';

interface InitCommandSpec {
  configKey: 'lint' | 'fmt';
  triggerFlags: Array<string>;
  defaultConfigFiles: Array<string>;
}

const INIT_COMMAND_SPECS = {
  lint: {
    configKey: 'lint',
    triggerFlags: ['--init'],
    defaultConfigFiles: ['.oxlintrc.json'],
  },
  fmt: {
    configKey: 'fmt',
    triggerFlags: ['--init', '--migrate'],
    defaultConfigFiles: ['.oxfmtrc.json', '.oxfmtrc.jsonc'],
  },
} satisfies Record<string, InitCommandSpec>;

function normalizeInitCommand(command: string | undefined): string | undefined {
  return command === 'format' ? 'fmt' : command;
}

export type InitCommandInspection =
  | { handled: false }
  | {
      handled: true;
      configKey: 'lint' | 'fmt';
      /** Whether the command converts the settings of another formatter. */
      isMigration: boolean;
      projectPath: string;
      viteConfigPathWithExistingKey?: string;
      configPathsAbsentBeforeRun: Array<string>;
    };

export type ApplyToolInitResult =
  | { handled: false; action?: never }
  | { handled: true; action: 'no-generated-config'; configKey: 'lint' | 'fmt' }
  | {
      handled: true;
      action: 'added' | 'skipped-existing' | 'skipped-conflict';
      configKey: 'lint' | 'fmt';
      viteConfigPath: string;
    };

function optionTerminatorIndex(args: Array<string>): number {
  const index = args.indexOf('--');
  return index === -1 ? args.length : index;
}

function hasTriggerFlag(args: Array<string>, triggerFlags: Array<string>): boolean {
  const limit = optionTerminatorIndex(args);
  for (let i = 0; i < limit; i++) {
    const arg = args[i];
    if (triggerFlags.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) {
      return true;
    }
  }
  return false;
}

function ensureViteConfigPath(projectPath: string): string {
  const existing = findViteConfig(projectPath);
  if (existing) {
    return existing;
  }
  const viteConfigPath = path.join(projectPath, 'vite.config.ts');
  fs.writeFileSync(
    viteConfigPath,
    `import { defineConfig } from '${VITE_PLUS_NAME}';

export default defineConfig({});
`,
  );
  return viteConfigPath;
}

async function vpFmt(cwd: string, filePath: string): Promise<void> {
  const { runCommandSilently } = await import('./utils/command.ts');
  const { binPath, envs } = await resolveFmt();
  const result = await runCommandSilently({
    command: binPath,
    args: ['--write', filePath],
    cwd,
    envs: {
      ...process.env,
      ...envs,
    },
  });
  if (result.exitCode !== 0) {
    warnMsg(
      `Failed to format ${filePath} with vp fmt:\n${result.stdout.toString()}${result.stderr.toString()}`,
    );
  }
}

function resolveInitSpec(command: string | undefined, args: Array<string>): InitCommandSpec | null {
  const normalizedCommand = normalizeInitCommand(command);
  if (!normalizedCommand || !hasOwnKey(INIT_COMMAND_SPECS, normalizedCommand)) {
    return null;
  }
  const spec = INIT_COMMAND_SPECS[normalizedCommand];
  if (!spec || !hasTriggerFlag(args, spec.triggerFlags)) {
    return null;
  }
  return spec;
}

function setsConfigKey(viteConfigPath: string, configKey: string): boolean {
  return (
    hasConfigKey(viteConfigPath, configKey) ||
    configKeyOverride(viteConfigPath, configKey) === 'always'
  );
}

export function inspectInitCommand(
  command: string | undefined,
  args: Array<string>,
  projectPath = process.cwd(),
): InitCommandInspection {
  const spec = resolveInitSpec(command, args);
  if (!spec) {
    return { handled: false };
  }

  const viteConfigPath = findViteConfig(projectPath);
  return {
    handled: true,
    configKey: spec.configKey,
    isMigration: hasTriggerFlag(args, ['--migrate']),
    projectPath,
    viteConfigPathWithExistingKey:
      viteConfigPath && setsConfigKey(viteConfigPath, spec.configKey) ? viteConfigPath : undefined,
    // The tools write their default filenames. --config is not an output path.
    configPathsAbsentBeforeRun: spec.defaultConfigFiles
      .map((filename) => path.join(projectPath, filename))
      .filter((file) => !fs.lstatSync(file, { throwIfNoEntry: false })),
  };
}

export async function applyToolInitConfigToViteConfig(
  inspection: InitCommandInspection,
): Promise<ApplyToolInitResult> {
  if (!inspection.handled) {
    return { handled: false };
  }
  const { configKey, isMigration, projectPath, configPathsAbsentBeforeRun } = inspection;
  const generatedConfigPath = configPathsAbsentBeforeRun.find((file) =>
    fs.lstatSync(file, { throwIfNoEntry: false })?.isFile(),
  );
  if (!generatedConfigPath) {
    return { handled: true, action: 'no-generated-config', configKey };
  }

  const viteConfigPath = ensureViteConfigPath(projectPath);
  if (setsConfigKey(viteConfigPath, configKey)) {
    fs.rmSync(generatedConfigPath, { force: true });
    return { handled: true, action: 'skipped-existing', configKey, viteConfigPath };
  }

  // A shared object can replace the default settings of `--init`, but not migrated settings.
  const canBeReplaced = configKeyOverride(viteConfigPath, configKey) === 'possible';
  if (
    canBeReplaced &&
    !isMigration &&
    !mergeJsonConfig(viteConfigPath, generatedConfigPath, configKey).updated &&
    mergeJsonConfig(viteConfigPath, generatedConfigPath, configKey, true).updated
  ) {
    fs.rmSync(generatedConfigPath, { force: true });
    return { handled: true, action: 'skipped-conflict', configKey, viteConfigPath };
  }

  if (configKey === 'lint') {
    fs.unlinkSync(generatedConfigPath);
    const { fixBaseUrlInTsconfig, hasBaseUrlInTsconfig } = await import('./utils/tsconfig.ts');
    await fixBaseUrlInTsconfig(projectPath);
    // Skip typeAware/typeCheck when tsconfig still has baseUrl (unsupported by TypeScript 7)
    const hasBaseUrl = hasBaseUrlInTsconfig(projectPath);
    const initConfig = createDefaultVitePlusLintConfig({
      includeTypeAwareDefaults: !hasBaseUrl,
    });
    if (hasBaseUrl) {
      warnMsg(BASEURL_TSCONFIG_WARNING);
    }
    fs.writeFileSync(generatedConfigPath, JSON.stringify(initConfig), { flag: 'wx' });
  }

  const mergeResult = mergeJsonConfig(
    viteConfigPath,
    generatedConfigPath,
    configKey,
    isMigration && canBeReplaced,
  );
  if (!mergeResult.updated) {
    throw new Error(
      configKey === 'lint'
        ? `Failed to initialize lint config in ${path.basename(viteConfigPath)}`
        : `Failed to merge ${path.basename(generatedConfigPath)} into ${path.basename(viteConfigPath)}`,
    );
  }

  fs.writeFileSync(viteConfigPath, mergeResult.content);
  const viteConfig = path.basename(viteConfigPath);
  if (isMigration && configKeyOverride(viteConfigPath, configKey) === 'possible') {
    warnMsg(
      `Another object in ${viteConfig} can replace the ${configKey} config. Check that it applies, then delete ${path.basename(generatedConfigPath)}.`,
    );
  } else {
    if (isMigration && canBeReplaced) {
      warnMsg(
        `The new ${configKey} config replaces the one that another object in ${viteConfig} can set.`,
      );
    }
    fs.rmSync(generatedConfigPath, { force: true });
  }
  await vpFmt(projectPath, path.relative(projectPath, viteConfigPath));
  return {
    handled: true,
    action: 'added',
    configKey,
    viteConfigPath,
  };
}
