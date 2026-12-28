import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { hasConfigKey, mergeJsonConfig } from '../binding/index.js';
import { createDefaultVitePlusLintConfig } from './oxlint-plugin-config.ts';
import { fmt as resolveFmt } from './resolve-fmt.ts';
import { BASEURL_TSCONFIG_WARNING, VITE_PLUS_NAME } from './utils/constants.ts';
import { readJsonFile } from './utils/json.ts';
import { hasOwnKey } from './utils/object.ts';
import { hasVitePlusDependency } from './utils/package.ts';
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
      projectPath: string;
      viteConfigPathWithExistingKey?: string;
      /** `--init` writes defaults, which must not replace the settings of a shared config. */
      hasProjectSettings: boolean;
      configPathsAbsentBeforeRun: Array<string>;
    };

export type ApplyToolInitResult =
  | { handled: false; action?: never }
  | { handled: true; action: 'no-generated-config'; configKey: 'lint' | 'fmt' }
  | {
      handled: true;
      action: 'added' | 'skipped-existing';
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

/**
 * Whether a config can import `vite-plus`, now or after `vp install`. It cannot in a project
 * that uses only the global CLI.
 */
function usesVitePlus(projectPath: string): boolean {
  try {
    createRequire(path.join(projectPath, 'package.json')).resolve(`${VITE_PLUS_NAME}/package.json`);
    return true;
  } catch {
    // Not installed. The project or its workspace root can still declare it.
  }
  for (let dir = projectPath; ; dir = path.dirname(dir)) {
    const packageJsonPath = path.join(dir, 'package.json');
    if (fs.existsSync(packageJsonPath) && hasVitePlusDependency(readJsonFile(packageJsonPath))) {
      return true;
    }
    if (dir === path.dirname(dir)) {
      return false;
    }
  }
}

function ensureViteConfigPath(projectPath: string, importsVitePlus: boolean): string {
  const existing = findViteConfig(projectPath);
  if (existing) {
    return existing;
  }
  const viteConfigPath = path.join(projectPath, 'vite.config.ts');
  fs.writeFileSync(
    viteConfigPath,
    importsVitePlus
      ? `import { defineConfig } from '${VITE_PLUS_NAME}';

export default defineConfig({});
`
      : 'export default {};\n',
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
    projectPath,
    viteConfigPathWithExistingKey:
      viteConfigPath && hasConfigKey(viteConfigPath, spec.configKey) ? viteConfigPath : undefined,
    hasProjectSettings: hasTriggerFlag(args, ['--migrate']),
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
  const { configKey, projectPath, hasProjectSettings, configPathsAbsentBeforeRun } = inspection;
  const generatedConfigPath = configPathsAbsentBeforeRun.find((file) =>
    fs.lstatSync(file, { throwIfNoEntry: false })?.isFile(),
  );
  if (!generatedConfigPath) {
    return { handled: true, action: 'no-generated-config', configKey };
  }

  const importsVitePlus = usesVitePlus(projectPath);
  const viteConfigPath = ensureViteConfigPath(projectPath, importsVitePlus);
  const { followsSpread, hasConfigBlock, placeMergedBlock, spreadNote } =
    await import('./migration/config-spread.ts');
  if (hasConfigBlock(viteConfigPath, configKey)) {
    fs.rmSync(generatedConfigPath, { force: true });
    return { handled: true, action: 'skipped-existing', configKey, viteConfigPath };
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
    if (!importsVitePlus) {
      delete initConfig.jsPlugins;
      delete initConfig.rules;
    }
    if (hasBaseUrl) {
      warnMsg(BASEURL_TSCONFIG_WARNING);
    }
    fs.writeFileSync(generatedConfigPath, JSON.stringify(initConfig), { flag: 'wx' });
  }

  const mergeResult = mergeJsonConfig(viteConfigPath, generatedConfigPath, configKey);
  if (!mergeResult.updated) {
    throw new Error(
      configKey === 'lint'
        ? `Failed to initialize lint config in ${path.basename(viteConfigPath)}`
        : `Failed to merge ${path.basename(generatedConfigPath)} into ${path.basename(viteConfigPath)}`,
    );
  }

  fs.writeFileSync(
    viteConfigPath,
    hasProjectSettings
      ? placeMergedBlock(viteConfigPath, mergeResult.content, configKey)
      : mergeResult.content,
  );
  if (followsSpread(viteConfigPath, configKey)) {
    warnMsg(
      spreadNote(path.basename(viteConfigPath), configKey, path.basename(generatedConfigPath)),
    );
  } else {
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
