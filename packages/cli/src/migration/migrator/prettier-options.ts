import path from 'node:path';
import type { ParseArgsConfig } from 'node:util';
import { parseArgs } from 'node:util';

import { braceExpand, minimatch } from 'minimatch';

import { listShellCommands, readLiteralConfig, rewritePrettier } from '../../../binding/index.js';
import type { JsonObject, JsonValue } from '../../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../../utils/json-value.ts';
import { readJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { detectConfigs, PRETTIER_PACKAGE_JSON_CONFIG } from '../detector.ts';
import { resolveSharedConfig } from '../migrator.ts';
import { listFileTypes } from './shared.ts';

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

/** The other options of the Prettier CLI that have a value. */
const VALUE_OPTIONS = [
  'cache-location',
  'cache-strategy',
  'config',
  'config-precedence',
  'cursor-offset',
  'ignore-path',
  'log-level',
  'parser',
  'plugin',
  'range-end',
  'range-start',
  'stdin-filepath',
];

const CLI_OPTIONS: ParseArgsConfig['options'] = {
  ...Object.fromEntries(VALUE_OPTIONS.map((name) => [name, { type: 'string' }])),
  ...Object.fromEntries(
    Array.from(OPTION_NAMES, ([flag, name]) => [
      flag,
      { type: typeof FORMAT_DEFAULTS[name] === 'boolean' ? 'boolean' : 'string' },
    ]),
  ),
};

const JS_FILES = ['.js', '.cjs', '.mjs', '.jsx'];
const TS_FILES = ['.ts', '.cts', '.mts', '.tsx'];

/** The files for which Oxfmt always selects the same parser as `prettier --parser <name>`. */
const PARSER_FILES = new Map([
  ['acorn', JS_FILES],
  ['angular', ['.component.html']],
  ['babel', JS_FILES],
  ['babel-ts', TS_FILES],
  ['css', ['.css', '.pcss', '.postcss']],
  ['espree', JS_FILES],
  ['glimmer', ['.hbs', '.handlebars']],
  ['graphql', ['.graphql', '.gql', '.graphqls']],
  ['json', ['.json']],
  ['json5', ['.json5']],
  ['jsonc', ['.jsonc']],
  ['less', ['.less']],
  ['markdown', ['.md', '.markdown']],
  ['mdx', ['.mdx']],
  ['meriyah', JS_FILES],
  ['mjml', ['.mjml']],
  ['scss', ['.scss']],
  ['typescript', TS_FILES],
  ['vue', ['.vue']],
  ['yaml', ['.yml', '.yaml']],
]);

/** JSON files that Oxfmt formats with `json-stringify`, as Prettier does without `--parser`. */
const MANIFESTS = ['package.json', 'composer.json'];

/** Where a command is. */
export interface CommandSource {
  file: string;
  /** The files of a lint-staged rule. A script has none. */
  pattern?: string;
}

/** Whether the command always gets file names as extra arguments. */
export const appendsFiles = ({ pattern }: CommandSource) => pattern !== undefined;

/** The Prettier config that became the `fmt` settings of the root. */
export interface ConvertedConfig {
  rootDir: string;
  /** The file, as in `detectConfigs`. */
  file?: string;
  /** The shared config that `package.json#prettier` loads. */
  sharedConfig?: string;
  /** The result of `findUnsupportedTypes`. */
  unsupportedTypes: ReadonlySet<string>;
}

/** Find the file types in lint-staged patterns that Oxfmt does not support, such as `*.wxs`. */
export async function findUnsupportedTypes(patterns: Array<string>): Promise<Set<string>> {
  const { format } = await import('oxfmt');
  const unsupported = new Set<string>();
  for (const type of new Set(patterns.flatMap(listFileTypes))) {
    const { errors } = await format(type.replace('*', 'file'), '');
    if (errors.length > 0) {
      unsupported.add(type);
    }
  }
  return unsupported;
}

/**
 * Find out why `vp fmt` formats differently from a Prettier command that migration can rewrite.
 * Without a reason, the result is `undefined`.
 */
export function findFormatDifference(
  command: string,
  source: CommandSource,
  converted: ConvertedConfig,
): string | undefined {
  if (!rewritePrettier(JSON.stringify({ command }), appendsFiles(source))) {
    return undefined;
  }
  const { file, pattern } = source;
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
    const files = tokens.flatMap((token) =>
      token.kind === 'positional' ||
      (token.kind === 'option' && token.name === 'stdin-filepath' && token.value)
        ? [token.value]
        : [],
    );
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
      } else if (name === 'parser' && !usesParser(String(value), [pattern ?? [], files].flat())) {
        return `has no --parser, and may not use the ${value} parser for these files`;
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
  // The rewritten rule would pass without a check of these files.
  const types = listFileTypes(pattern ?? '').filter((type) => converted.unsupportedTypes.has(type));
  return types.length > 0 ? `does not support ${types.join(', ')} files` : undefined;
}

/** Whether Oxfmt uses this parser for all files that the patterns match. */
function usesParser(parser: string, patterns: Array<string>): boolean {
  // A pattern such as `!dist/**` only leaves files out.
  const files = patterns
    .filter((pattern) => !/^!(?!\()/.test(pattern))
    .flatMap((pattern) => braceExpand(pattern));
  return (
    files.length > 0 &&
    files.every(
      (file) =>
        PARSER_FILES.get(parser)?.some((ending) => file.endsWith(ending)) &&
        !MANIFESTS.some((name) => minimatch(name, path.posix.basename(file), { nonegate: true })),
    )
  );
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
