import fs from 'node:fs';
import path from 'node:path';

import type { WorkspacePackage } from '../types/index.ts';
import { VITE_CONFIG_FILES } from '../utils/constants.ts';
import type { JsonObject } from '../utils/json.ts';
import { isJsonObject, parseJsonValue, readJsonFile } from '../utils/json.ts';

export interface ConfigFiles {
  viteConfig?: string;
  vitestConfig?: string;
  tsdownConfig?: string;
  tsupConfig?: string;
  oxlintConfig?: string; // JSON only, see `oxlintModuleConfig`
  oxlintModuleConfig?: string;
  oxfmtConfig?: string; // JSON only, see `oxfmtModuleConfig`
  oxfmtModuleConfig?: string;
  eslintConfig?: string;
  eslintLegacyConfig?: string;
  prettierConfig?: string; // e.g. '.prettierrc.json', 'prettier.config.js', PRETTIER_PACKAGE_JSON_CONFIG
  prettierIgnore?: boolean;
  nvmrcFile?: boolean;
  voltaNode?: string;
}

// Sentinel value indicating Prettier config lives inside package.json "prettier" key.
export const PRETTIER_PACKAGE_JSON_CONFIG = 'package.json#prettier';

// Sentinel value indicating tsup config lives inside package.json "tsup" key.
export const TSUP_PACKAGE_JSON_CONFIG = 'package.json#tsup';

// All known tsup config file names (standalone files only).
// https://tsup.egoist.dev/#using-a-config-file
export const TSUP_CONFIG_FILES = [
  'tsup.config.ts',
  'tsup.config.mts',
  'tsup.config.cts',
  'tsup.config.js',
  'tsup.config.mjs',
  'tsup.config.cjs',
  'tsup.config.json',
] as const;

// All known Prettier config file names (standalone files only).
// https://prettier.io/docs/configuration
export const PRETTIER_CONFIG_FILES = [
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.json5',
  '.prettierrc.yaml',
  '.prettierrc.yml',
  '.prettierrc.toml',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  '.prettierrc.ts',
  '.prettierrc.cts',
  '.prettierrc.mts',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
  'prettier.config.ts',
  'prettier.config.cts',
  'prettier.config.mts',
] as const;

// https://oxc.rs/docs/guide/usage/linter/config.html
export const OXLINT_JSON_CONFIG_FILES = ['.oxlintrc.json', '.oxlintrc.jsonc'] as const;
export const OXLINT_MODULE_CONFIG_FILES = ['oxlint.config.ts', 'oxlint.config.mts'] as const;
// https://oxc.rs/docs/guide/usage/formatter/config.html
export const OXFMT_JSON_CONFIG_FILES = ['.oxfmtrc.json', '.oxfmtrc.jsonc'] as const;
export const OXFMT_MODULE_CONFIG_FILES = ['oxfmt.config.ts', 'oxfmt.config.mts'] as const;

const CONFIG_SCRIPT_EXTENSIONS = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'] as const;

const MIGRATION_WARNING_DETECTIONS = [
  {
    packageName: 'rollup',
    match: 'all',
    configFiles: CONFIG_SCRIPT_EXTENSIONS.map((extension) => `rollup.config.${extension}`),
    warning:
      'Rollup configuration detected. Rollup is API-compatible with Rolldown and can be migrated first before migrating further to tsdown or Vite. Once migrated to tsdown or Vite, re-run vp migrate.',
  },
  {
    packageName: 'rolldown',
    match: 'all',
    configFiles: CONFIG_SCRIPT_EXTENSIONS.map((extension) => `rolldown.config.${extension}`),
    warning:
      'Rolldown configuration detected. Rolldown can be migrated to tsdown or Vite, and it is recommended to do so. Once migrated, re-run vp migrate.',
  },
  {
    packageName: 'jest',
    match: 'all',
    configFiles: [
      ...CONFIG_SCRIPT_EXTENSIONS.map((extension) => `jest.config.${extension}`),
      'jest.config.json',
    ],
    packageJsonField: 'jest',
    warning:
      'Jest configuration detected. vp migrate does not convert Jest tests, config, or dependencies. Follow node_modules/vite-plus/docs/guide/migrate-jest.md (online: https://viteplus.dev/guide/migrate-jest; upstream Vitest guide: https://vitest.dev/guide/migration/jest): move jest.config into test in vite.config.ts, rewrite jest.* APIs to vi from vite-plus/test, switch @testing-library/jest-dom setup to @testing-library/jest-dom/vitest, update Jest globals types to vite-plus/test, run scripts through vp test, and remove jest, ts-jest/babel-jest, @types/jest, and jest-environment-* packages.',
  },
  {
    packageName: 'turbo',
    match: 'any',
    configFiles: ['turbo.json', 'turbo.jsonc'],
    warning:
      'Turborepo detected. Task orchestration and caching were not migrated. vp run does not read Turborepo configuration. See https://viteplus.dev/guide/run and https://viteplus.dev/guide/cache.',
  },
] as const;

const JEST_SOURCE_EXTENSIONS = new Set([
  ...CONFIG_SCRIPT_EXTENSIONS.map((extension) => `.${extension}`),
  '.jsx',
  '.tsx',
]);
const JEST_SCAN_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.output',
  '.turbo',
]);
const JEST_NAMESPACE_TYPES = /(?:^|\n)\s*declare\s+namespace\s+jest\b/;
const JEST_NAMESPACE_MATCHERS = /interface\s+(?:Matchers|CustomMatchers)\b/;
const JEST_MATCHER_REGISTRATION = /\bexpect\s*\.\s*extend\s*\(/;
const JEST_MATCHER_TYPES_GUIDE =
  'Local guide: node_modules/vite-plus/docs/guide/migrate-jest.md#custom-matchers-and-testing-library-jest-dom';
const JEST_MATCHER_TYPES_REVIEW =
  "Jest custom matcher types do not augment Vitest 5. Declare each matcher directly on interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> in declare module 'vite-plus/test' (or 'vitest'). Return R for synchronous matchers and Promise<void> for asynchronous matchers. Avoid Assertion<T> extends CustomMatchers<T>. TypeScript can miss an incorrect return type when tests discard the result.";

function hasDependency(packageJson: JsonObject, packageName: string): boolean {
  return ['dependencies', 'devDependencies', 'optionalDependencies'].some((field) => {
    const dependencies = packageJson[field];
    return typeof dependencies === 'object' && dependencies !== null && packageName in dependencies;
  });
}

function jestMatcherKinds(file: string): Array<string> {
  let source: string;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const kinds: Array<string> = [];
  if (JEST_NAMESPACE_TYPES.test(source) && JEST_NAMESPACE_MATCHERS.test(source)) {
    kinds.push('declare namespace jest');
  }
  if (JEST_MATCHER_REGISTRATION.test(source)) {
    kinds.push('expect.extend');
  }
  return kinds;
}

/**
 * Vitest accepts Jest's `expect.extend` at runtime, but TypeScript can miss
 * incorrectly typed matchers when a test discards the assertion result.
 */
function formatJestMatcherTypesWarning(
  workspaceRoot: string,
  jestPackages: ReadonlyArray<string>,
): string | undefined {
  // Limit the advisory scan to one second across the workspace.
  const deadline = Date.now() + 1000;
  const findings = new Set<string>();

  function scan(directory: string): void {
    if (Date.now() >= deadline) {
      return;
    }
    let entries: Array<fs.Dirent>;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (Date.now() >= deadline) {
        return;
      }
      if (entry.isDirectory()) {
        if (!JEST_SCAN_SKIP_DIRS.has(entry.name)) {
          scan(path.join(directory, entry.name));
        }
        continue;
      }
      if (!entry.isFile() || !JEST_SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
        continue;
      }
      const file = path.join(directory, entry.name);
      const kinds = jestMatcherKinds(file);
      if (kinds.length > 0) {
        const relative = path.relative(workspaceRoot, file).split(path.sep).join('/');
        findings.add(
          `  ${relative} (${kinds.join(', ')})\n    REVIEW [jest-matcher-types] ${JEST_MATCHER_TYPES_REVIEW}\n    ${JEST_MATCHER_TYPES_GUIDE}`,
        );
      }
    }
  }

  for (const directory of jestPackages) {
    if (Date.now() >= deadline) {
      break;
    }
    scan(directory);
  }
  if (findings.size === 0) {
    return undefined;
  }
  return `Jest custom matcher migration needs review:\n${[...findings].toSorted().join('\n')}`;
}

/**
 * Detect tools that need manual migration advice.
 */
export function detectMigrationWarnings(
  projectPath: string,
  packages: ReadonlyArray<WorkspacePackage> = [],
): Array<string> {
  const projectPaths = [
    projectPath,
    ...packages.map((workspacePackage) => path.join(projectPath, workspacePackage.path)),
  ];
  const detected = new Set<string>();
  const jestPackages: Array<string> = [];
  let rootPackageJson: JsonObject | undefined;

  for (const currentPath of projectPaths) {
    const packageJsonPath = path.join(currentPath, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
      continue;
    }

    let packageJson: JsonObject;
    try {
      packageJson = readJsonFile(packageJsonPath);
    } catch {
      continue;
    }
    if (currentPath === projectPath) {
      rootPackageJson = packageJson;
    }
    if (hasDependency(packageJson, 'jest')) {
      jestPackages.push(currentPath);
    }

    for (const detection of MIGRATION_WARNING_DETECTIONS) {
      const hasPackage =
        hasDependency(packageJson, detection.packageName) ||
        (currentPath !== projectPath &&
          rootPackageJson !== undefined &&
          hasDependency(rootPackageJson, detection.packageName));
      if (detection.match === 'all' && !hasPackage) {
        continue;
      }
      const hasConfig =
        detection.configFiles.some((configFile) =>
          fs.existsSync(path.join(currentPath, configFile)),
        ) ||
        ('packageJsonField' in detection && Object.hasOwn(packageJson, detection.packageJsonField));

      if (detection.match === 'any' ? hasPackage || hasConfig : hasPackage && hasConfig) {
        detected.add(detection.warning);
      }
    }
  }

  const warnings: Array<string> = MIGRATION_WARNING_DETECTIONS.flatMap(({ warning }) =>
    detected.has(warning) ? [warning] : [],
  );
  const matcherTypesWarning = formatJestMatcherTypesWarning(projectPath, jestPackages);
  if (matcherTypesWarning) {
    warnings.push(matcherTypesWarning);
  }
  return warnings;
}

// https://oxc.rs/docs/guide/usage/linter/config.html#configuration-file-format
export function detectOxlintConfig(projectPath: string): string | undefined {
  return OXLINT_JSON_CONFIG_FILES.find((config) => fs.existsSync(path.join(projectPath, config)));
}

export function detectConfigs(projectPath: string): ConfigFiles {
  const configs: ConfigFiles = {};

  for (const config of VITE_CONFIG_FILES) {
    if (fs.existsSync(path.join(projectPath, config))) {
      configs.viteConfig = config;
      break;
    }
  }

  // Check for vitest.config.*
  // https://vitest.dev/config/
  const vitestConfigs = [
    'vitest.config.ts',
    'vitest.config.mts',
    'vitest.config.cts',
    'vitest.config.js',
    'vitest.config.mjs',
    'vitest.config.cjs',
  ];
  for (const config of vitestConfigs) {
    if (fs.existsSync(path.join(projectPath, config))) {
      configs.vitestConfig = config;
      break;
    }
  }

  // Check for tsdown.config.*
  // https://tsdown.dev/options/config-file
  const tsdownConfigs = [
    'tsdown.config.ts',
    'tsdown.config.mts',
    'tsdown.config.cts',
    'tsdown.config.js',
    'tsdown.config.mjs',
    'tsdown.config.cjs',
    'tsdown.config.json',
    'tsdown.config',
  ];
  // Additionally, you can define your configuration directly in the `tsdown` field of your package.json file
  for (const config of tsdownConfigs) {
    if (fs.existsSync(path.join(projectPath, config))) {
      configs.tsdownConfig = config;
      break;
    }
  }

  // Check for tsup.config.* (still detected even though tsdown supersedes it —
  // `promptTsupMigration` / `detectTsupProject` use this to offer the tsup →
  // tsdown migration).
  // https://tsup.egoist.dev/#using-a-config-file
  for (const config of TSUP_CONFIG_FILES) {
    if (fs.existsSync(path.join(projectPath, config))) {
      configs.tsupConfig = config;
      break;
    }
  }

  const oxlintConfig = detectOxlintConfig(projectPath);
  if (oxlintConfig) {
    configs.oxlintConfig = oxlintConfig;
  }

  const exists = (config: string) => fs.existsSync(path.join(projectPath, config));
  const oxfmtConfig = OXFMT_JSON_CONFIG_FILES.find(exists);
  if (oxfmtConfig) {
    configs.oxfmtConfig = oxfmtConfig;
  }
  const oxlintModuleConfig = OXLINT_MODULE_CONFIG_FILES.find(exists);
  if (oxlintModuleConfig) {
    configs.oxlintModuleConfig = oxlintModuleConfig;
  }
  const oxfmtModuleConfig = OXFMT_MODULE_CONFIG_FILES.find(exists);
  if (oxfmtModuleConfig) {
    configs.oxfmtModuleConfig = oxfmtModuleConfig;
  }

  // Check for eslint configs (flat config only)
  // https://eslint.org/docs/latest/use/configure/configuration-files
  const eslintConfigs = [
    'eslint.config.js',
    'eslint.config.mjs',
    'eslint.config.cjs',
    'eslint.config.ts',
    'eslint.config.mts',
    'eslint.config.cts',
  ];
  for (const config of eslintConfigs) {
    if (fs.existsSync(path.join(projectPath, config))) {
      configs.eslintConfig = config;
      break;
    }
  }

  // Check for legacy eslint configs (.eslintrc*)
  // https://eslint.org/docs/latest/use/configure/configuration-files-deprecated
  const eslintLegacyConfigs = [
    '.eslintrc',
    '.eslintrc.json',
    '.eslintrc.js',
    '.eslintrc.cjs',
    '.eslintrc.yaml',
    '.eslintrc.yml',
  ];
  for (const config of eslintLegacyConfigs) {
    if (fs.existsSync(path.join(projectPath, config))) {
      configs.eslintLegacyConfig = config;
      break;
    }
  }

  // Check for prettier configs
  for (const config of PRETTIER_CONFIG_FILES) {
    if (fs.existsSync(path.join(projectPath, config))) {
      configs.prettierConfig = config;
      break;
    }
  }
  // Check for .prettierignore
  if (fs.existsSync(path.join(projectPath, '.prettierignore'))) {
    configs.prettierIgnore = true;
  }

  // Check for .nvmrc (nvm)
  if (fs.existsSync(path.join(projectPath, '.nvmrc'))) {
    configs.nvmrcFile = true;
  }

  // Check package.json for "prettier" key and Volta node version
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (fs.existsSync(packageJsonPath)) {
    try {
      const content = fs.readFileSync(packageJsonPath, 'utf8');
      const parsed = parseJsonValue(content);
      const pkg = isJsonObject(parsed) ? parsed : {};

      if (!configs.prettierConfig && pkg.prettier) {
        configs.prettierConfig = PRETTIER_PACKAGE_JSON_CONFIG;
      }

      if (!configs.tsupConfig && pkg.tsup) {
        configs.tsupConfig = TSUP_PACKAGE_JSON_CONFIG;
      }

      const voltaNode = isJsonObject(pkg.volta) ? pkg.volta.node : undefined;
      if (typeof voltaNode === 'string') {
        configs.voltaNode = voltaNode;
      }
    } catch {
      // ignore parse errors
    }
  }

  return configs;
}
