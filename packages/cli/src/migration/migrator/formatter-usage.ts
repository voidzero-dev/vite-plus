import fs from 'node:fs';
import path from 'node:path';

import { readLiteralConfig } from '../../../binding/index.js';
import { isJsonFile } from '../../utils/json.ts';
import { readYamlFile } from '../../utils/yaml.ts';
import { hasConfigBlock } from '../config-spread.ts';
import { detectConfigs } from '../detector.ts';
import { hasOnlyInjectedDefaults, readStringValues, runsOxfmt } from '../migrator.ts';
import {
  LINT_STAGED_ALL_CONFIG_FILES,
  readCommandRecords,
  readPackageJsonIfExists,
} from './shared.ts';

const RUNS_PRETTIER = /(^|[\s"'(;&/])prettier(@\S+)?\s/m;
/** Prettier with one of the `options`, unlike `npm run prettier` or a filter in a pipe. */
const runsPrettierWith = (options: string) =>
  new RegExp(
    String.raw`(^|[\s"'(;&/])prettier(@\S+)? ("[^"\n]*"|'[^'\n]*'|[^\n;&|"'])*?(?<=\s)(${options})\b`,
    'm',
  );
// Prettier also accepts combined short options, such as `-uw`.
const WRITES_WITH_PRETTIER = runsPrettierWith('-[clu]*w[cluw]*|--write');
const FORMATS_WITH_PRETTIER = runsPrettierWith('-u*[clw][cluw]*|--(write|check|list-different)');
const DEFAULT_COMMIT_HOOK = /(["'])\*\1\s*:\s*(["'])vp check --fix\2/g;

/** What shows the formatter of a package. Each caller decides what it means for its step. */
export interface FormatterUsage {
  dir: string;
  /** Whether package.json has the `prettier` dependency. Code can also use it as a library. */
  hasPrettier: boolean;
  /** The Prettier config, as in `detectConfigs`. */
  prettierConfig?: string;
  /** The scripts and lint-staged rules. */
  commands: Array<string>;
  viteConfigPath?: string;
  /** The strings in the Vite config, such as the tasks and the rules of `vp staged`. */
  viteCommands: Array<string>;
  /** `viteCommands` without the default commit hook, which Vite+ adds without asking. */
  customViteCommands: Array<string>;
}

/** The strings at any depth of a JSON or YAML value. */
function readStrings(value: unknown): Array<string> {
  if (typeof value === 'string') {
    return [value];
  }
  return value && typeof value === 'object' ? Object.values(value).flatMap(readStrings) : [];
}

/** The commands in a lint-staged config that is not JSON, without its comments. */
function readLintStagedStrings(file: string): Array<string> {
  if (/\.[cm]?[jt]s$/.test(file)) {
    return readStringValues(file, fs.readFileSync(file, 'utf8'));
  }
  try {
    return readStrings(readYamlFile(file));
  } catch {
    return [];
  }
}

/** Collect the formatter dependency, config, and commands of the package in `dir`. */
export function collectFormatterUsage(dir: string): FormatterUsage {
  const { prettierConfig, viteConfig } = detectConfigs(dir);
  const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
  const viteConfigPath = viteConfig && path.join(dir, viteConfig);
  const viteSource = viteConfigPath ? fs.readFileSync(viteConfigPath, 'utf8') : '';
  const readViteStrings = (source: string) =>
    viteConfigPath ? readStringValues(viteConfigPath, source) : [];
  // Migration does not rewrite these lint-staged configs, but their commands still run.
  const otherStagedConfigs = LINT_STAGED_ALL_CONFIG_FILES.map((name) =>
    path.join(dir, name),
  ).filter((file) => fs.existsSync(file) && !isJsonFile(file));
  return {
    dir,
    hasPrettier: !!(pkg?.devDependencies?.prettier || pkg?.dependencies?.prettier),
    prettierConfig,
    commands: [
      ...readCommandRecords(dir).flatMap(({ record }) => readStrings(record)),
      ...otherStagedConfigs.flatMap(readLintStagedStrings),
    ],
    viteConfigPath,
    viteCommands: readViteStrings(viteSource),
    customViteCommands: readViteStrings(viteSource.replaceAll(DEFAULT_COMMIT_HOOK, "'*': ''")),
  };
}

/**
 * The formatter in the scripts, tasks, and commit hook of a package. Oxfmt counts if they run
 * both. The default hook does not count.
 *
 * With `onlyWrites`, Prettier does not count if it only checks files.
 */
export function findFormatterInCommands(
  { dir, commands, customViteCommands }: FormatterUsage,
  onlyWrites = false,
): 'oxfmt' | 'prettier' | undefined {
  const allCommands = [...commands, ...customViteCommands];
  if (allCommands.some((command) => runsOxfmt(command, dir))) {
    return 'oxfmt';
  }
  const prettier = onlyWrites ? WRITES_WITH_PRETTIER : FORMATS_WITH_PRETTIER;
  return allCommands.some((command) => prettier.test(command)) ? 'prettier' : undefined;
}

/**
 * Whether a package has a Prettier config or command, and no command or `fmt` settings for Oxfmt.
 * The caller checks that the project still has Prettier.
 */
export function usesPrettier({
  dir,
  prettierConfig,
  commands,
  viteConfigPath,
  viteCommands,
}: FormatterUsage): boolean {
  if (
    !(prettierConfig || commands.some((command) => RUNS_PRETTIER.test(command))) ||
    // A task in `run.tasks` can run Oxfmt too.
    [...commands, ...viteCommands].some((command) => runsOxfmt(command, dir))
  ) {
    return false;
  }
  if (!viteConfigPath) {
    return true;
  }
  const settings = readLiteralConfig(viteConfigPath, ['fmt']);
  return (
    settings === '{}' ||
    hasOnlyInjectedDefaults(viteConfigPath, 'fmt') ||
    // `null`: only running the config tells what it sets.
    (settings === null && !hasConfigBlock(viteConfigPath, 'fmt'))
  );
}
