import path from 'node:path';
import type { ParseArgsConfig } from 'node:util';
import { parseArgs } from 'node:util';

import { listShellCommands, readLiteralConfig, rewritePrettier } from '../../../binding/index.js';
import type { JsonObject, JsonValue } from '../../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../../utils/json-value.ts';
import { readJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { detectConfigs, PRETTIER_PACKAGE_JSON_CONFIG } from '../detector.ts';
import { resolveSharedConfig } from '../migrator.ts';

/** The format options of the Prettier CLI, with the default of Oxfmt. */
const FORMAT_DEFAULTS: Record<string, boolean | number | string> = {
  arrowParens: 'always',
  bracketSameLine: false,
  bracketSpacing: true,
  embeddedLanguageFormatting: 'auto',
  endOfLine: 'lf',
  experimentalOperatorPosition: 'end',
  experimentalTernaries: false,
  htmlWhitespaceSensitivity: 'css',
  insertPragma: false,
  jsxSingleQuote: false,
  objectWrap: 'preserve',
  printWidth: 100,
  proseWrap: 'preserve',
  quoteProps: 'as-needed',
  requirePragma: false,
  semi: true,
  singleAttributePerLine: false,
  singleQuote: false,
  tabWidth: 2,
  trailingComma: 'all',
  useTabs: false,
  vueIndentScriptAndStyle: false,
};

const OPTION_NAMES = new Map(
  Object.keys(FORMAT_DEFAULTS).map((name) => [
    name.replaceAll(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
    name,
  ]),
);

const CLI_OPTIONS: ParseArgsConfig['options'] = {
  config: { type: 'string' },
  ...Object.fromEntries(
    Array.from(OPTION_NAMES, ([flag, name]) => [
      flag,
      { type: typeof FORMAT_DEFAULTS[name] === 'boolean' ? 'boolean' : 'string' },
    ]),
  ),
};

/** The Prettier config that became the `fmt` settings of the root. */
export interface ConvertedConfig {
  rootDir: string;
  /** The file, as in `detectConfigs`. */
  file?: string;
  /** The shared config that `package.json#prettier` loads. */
  sharedConfig?: string;
}

/**
 * Find out why `vp fmt` formats differently from a Prettier command that migration can rewrite.
 * `file` has the command. Without a reason, the result is `undefined`.
 */
export function findFormatDifference(
  command: string,
  file: string,
  converted: ConvertedConfig,
): string | undefined {
  if (!rewritePrettier(JSON.stringify({ command }))) {
    return undefined;
  }
  const dir = path.dirname(file);
  // Migration already moves the scripts and rules in package.json to the settings of the root.
  const ownConfig = path.basename(file) !== 'package.json' && findOwnConfig(dir, converted);
  if (ownConfig) {
    return `does not read ${displayRelative(ownConfig, converted.rootDir)}`;
  }
  for (const words of listShellCommands(command)) {
    const start = words.indexOf('prettier') + 1;
    const { tokens } = parseArgs({
      args: start > 0 ? words.slice(start) : [],
      options: CLI_OPTIONS,
      allowNegative: true,
      strict: false,
      tokens: true,
    });
    for (const token of tokens) {
      if (token.kind !== 'option') {
        continue;
      }
      const { name, rawName, value } = token;
      const option = OPTION_NAMES.get(name);
      if (option) {
        const setting = value ?? !rawName.startsWith('--no-');
        if (!hasSetting(converted.rootDir, option, setting)) {
          return `has no ${rawName}, and the fmt settings differ from it`;
        }
      } else if (name === 'config' && value === undefined) {
        return `has no ${rawName}`;
      } else if (
        name === 'config' &&
        !isConvertedFile(path.resolve(dir, String(value)), converted)
      ) {
        return `does not read ${value}`;
      }
    }
  }
  return undefined;
}

const isConvertedFile = (file: string, { rootDir, file: name }: ConvertedConfig) =>
  file ===
  path.join(rootDir, name === PRETTIER_PACKAGE_JSON_CONFIG ? 'package.json' : (name ?? ''));

/** The Prettier config of a workspace package, which migration does not convert. */
function findOwnConfig(
  dir: string,
  { rootDir, sharedConfig }: ConvertedConfig,
): string | undefined {
  const config = dir === rootDir ? undefined : detectConfigs(dir).prettierConfig;
  if (config !== PRETTIER_PACKAGE_JSON_CONFIG) {
    return config && path.join(dir, config);
  }
  const packageJsonPath = path.join(dir, 'package.json');
  const isCopy =
    !!sharedConfig && resolveSharedConfig(dir, readJsonFile(packageJsonPath)) === sharedConfig;
  return isCopy ? undefined : packageJsonPath;
}

/** Whether the `fmt` settings of the root give an option this value in every file. */
function hasSetting(rootDir: string, option: string, value: boolean | string): boolean {
  const { viteConfig } = detectConfigs(rootDir);
  const json = viteConfig ? readLiteralConfig(path.join(rootDir, viteConfig), ['fmt']) : '{}';
  // `null`: only running the config tells what it sets.
  if (json === null) {
    return false;
  }
  const { fmt } = parseJsonObject(json);
  const settings = isObjectValue(fmt) ? fmt : {};
  const overrides = Array.isArray(settings.overrides) ? settings.overrides : [];
  return [{ [option]: FORMAT_DEFAULTS[option], ...settings }, ...overrides.map(optionsOf)].every(
    ({ [option]: setting = value }) =>
      typeof setting !== 'object' && String(setting) === String(value),
  );
}

const optionsOf = (override: JsonValue): JsonObject =>
  isObjectValue(override) && isObjectValue(override.options) ? override.options : {};
