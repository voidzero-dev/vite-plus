import fs from 'node:fs';
import path from 'node:path';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { globSync } from 'tinyglobby';
import { satisfies } from 'verkit';

import type { WorkspaceInfo } from '../../types/index.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { isJsonObject, isObjectValue } from '../../utils/json-value.ts';
import { applyJsoncEdit } from '../../utils/json.ts';
import { detectPackageMetadata } from '../../utils/package.ts';
import { displayRelative } from '../../utils/path.ts';
import {
  findReferencedTsconfigFiles,
  findTsconfigFiles,
  hasTypesToRewriteInTsconfig,
  readTsconfigOption,
  removeDeprecatedTsconfigFalseOption,
  rewriteTypesInTsconfig,
  tsNodeOptionsOf,
} from '../../utils/tsconfig.ts';
import type { MigrationReport } from '../report.ts';
import {
  packageDeclaresRuntimeDependency,
  readPackageJsonIfExists,
  warnMigration,
} from './shared.ts';
import { getWorkspaceProjectPaths } from './source-scan.ts';

// A package that declares tsdown at runtime keeps its tsdown imports, so its
// tsconfig keeps the `tsdown/client` types too.
function keepsTsdown(projectPath: string): boolean {
  return packageDeclaresRuntimeDependency(projectPath, 'tsdown');
}

type TsconfigWorkspace = Partial<Pick<WorkspaceInfo, 'packages' | 'workspacePatterns'>>;

function findTypeConfigs(projectPath: string, workspace?: TsconfigWorkspace): Array<string> {
  // A standalone pnpm project can have a workspace file just for catalogs or overrides.
  if (
    workspace &&
    !workspace.packages?.some((pkg) => pkg.path !== '.') &&
    !workspace.workspacePatterns?.some((pattern) => pattern !== '.')
  ) {
    return findReferencedTsconfigFiles(projectPath);
  }
  return findTsconfigFiles(projectPath);
}

export function cleanupDeprecatedTsconfigOptions(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
): void {
  const deprecatedOptions = ['esModuleInterop', 'allowSyntheticDefaultImports'];
  const files = findTsconfigFiles(projectPath);
  for (const filePath of files) {
    for (const name of deprecatedOptions) {
      if (removeDeprecatedTsconfigFalseOption(filePath, name)) {
        if (report) {
          report.removedConfigCount++;
        }
        if (!silent) {
          promptLog.success(`✔ Removed ${name}: false from ${displayRelative(filePath)}`);
        }
        warnMigration(
          `Removed \`"${name}": false\` from ${displayRelative(filePath)} — this option has been deprecated. See https://github.com/microsoft/TypeScript/issues/62529`,
          report,
        );
      }
    }
  }
}

const NODE10_RE = /^node(?:10)?$/i;
const ES_RE = /^(?:es(?:6|next|20\d{2})|preserve)$/i;
const COMMONJS_SCRIPT_RE = /(?:\bmodule|\s-m)[\s=:\\"']+(?:commonjs|umd|amd|system)\b/i;
const TSC_COMMAND_RE = /\btsc\b[^;&|]*/gi;

function matches(value: JsonValue | undefined, pattern: RegExp): boolean {
  return typeof value === 'string' && pattern.test(value);
}

/** Returns `undefined` for a base that leaves the module to the configs that extend it. */
function hasEsModule(tsconfigPath: string, setsResolution: boolean): boolean | undefined {
  const tsNodeModule = readTsconfigOption(tsconfigPath, 'module', tsNodeOptionsOf);
  if (tsNodeModule && !matches(tsNodeModule.value, ES_RE)) {
    return false;
  }
  // Without `module`, TypeScript 5 derives it from `target` and defaults to CommonJS.
  const option =
    readTsconfigOption(tsconfigPath, 'module') ?? readTsconfigOption(tsconfigPath, 'target');
  if (option) {
    return matches(option.value, ES_RE);
  }
  return setsResolution && path.basename(tsconfigPath) !== 'tsconfig.json' ? undefined : false;
}

function findPackageDir(filePath: string): string {
  let dir = path.dirname(filePath);
  while (!fs.existsSync(path.join(dir, 'package.json')) && dir !== path.dirname(dir)) {
    dir = path.dirname(dir);
  }
  return dir;
}

function usesTypeScript4(packageDir: string): boolean {
  const version = detectPackageMetadata(packageDir, 'typescript')?.version;
  return version !== undefined && satisfies(version, '<5.0.0');
}

function readScripts(packageDir: string): Array<string> {
  const pkg: unknown = readPackageJsonIfExists(path.join(packageDir, 'package.json'));
  const scripts = isJsonObject(pkg) ? pkg.scripts : undefined;
  return (isObjectValue(scripts) ? Object.values(scripts) : []).filter(
    (script) => typeof script === 'string',
  );
}

/** Find the config files that package scripts pass to `tsc -p` or `tsc -b`, whatever their names. */
function findScriptConfigs(packageDir: string): Array<string> {
  return readScripts(packageDir)
    .flatMap((script) => script.match(TSC_COMMAND_RE) ?? [])
    .flatMap((command) => command.match(/"[^"]+\.json"|'[^']+\.json'|[^\s"']+\.json/g) ?? [])
    .map((file) => path.resolve(packageDir, file.replaceAll(/["']/g, '')));
}

function buildsCommonJs(packageDir: string): boolean {
  return readScripts(packageDir)
    .flatMap((script) => script.split(/[&|;]/))
    .some((command) => COMMONJS_SCRIPT_RE.test(command) && !command.includes('--moduleResolution'));
}

function needsNode10(packageDir: string): boolean {
  return usesTypeScript4(packageDir) || buildsCommonJs(packageDir);
}

/**
 * TypeScript 7, which type-aware linting uses, removed `moduleResolution: node`.
 * TypeScript 4 does not know `bundler`, and TypeScript 5 rejects it with a
 * CommonJS `module`, so replace a value only when it suits every config that
 * inherits it.
 */
export function replaceNode10ModuleResolution(
  workspace: Pick<WorkspaceInfo, 'rootDir' | 'packages'>,
  report?: MigrationReport,
): void {
  const rootDir = fs.realpathSync(workspace.rootDir);
  const packageDirs = getWorkspaceProjectPaths({ ...workspace, rootDir });
  const named = globSync('**/*tsconfig*.json', {
    cwd: rootDir,
    absolute: true,
    dot: true,
    expandDirectories: false,
    followSymbolicLinks: false,
    ignore: ['**/{node_modules,.cache,.git,.next,.nuxt,.output,.svelte-kit,.turbo,.vite,.yarn}/**'],
  }).map((file) => path.normalize(file));
  const dirs = new Set([...packageDirs, ...named.map((file) => path.dirname(file))]);
  const scriptConfigs = new Map(packageDirs.map((dir) => [dir, findScriptConfigs(dir)]));
  const configs = new Set([...named, ...Array.from(dirs, findReferencedTsconfigFiles).flat()]);

  const rootNeedsNode10 = needsNode10(rootDir);
  const replaceable = new Map<string, boolean | undefined>();
  for (const config of new Set([...configs, ...Array.from(scriptConfigs.values()).flat()])) {
    const resolution = readTsconfigOption(config, 'moduleResolution');
    if (!resolution || !matches(resolution.value, NODE10_RE)) {
      continue;
    }
    const source = fs.realpathSync(resolution.file);
    // A config that only scripts use can keep the option in a base, but is not changed itself.
    if (!configs.has(config) && !replaceable.has(source)) {
      continue;
    }
    const previous = replaceable.get(source);
    const scriptDirs = packageDirs.filter((dir) => scriptConfigs.get(dir)?.includes(config));
    const current =
      rootNeedsNode10 || [findPackageDir(config), ...scriptDirs].some(needsNode10)
        ? false
        : hasEsModule(config, resolution.file === config && scriptDirs.length === 0);
    replaceable.set(source, previous === false ? false : (current ?? previous));
  }

  for (const [filePath, replace] of replaceable) {
    // The file can belong to a dependency or to a project outside the workspace.
    if (!packageDirs.includes(findPackageDir(filePath))) {
      continue;
    }
    if (!replace) {
      warnMigration(
        `${displayRelative(filePath)} uses \`moduleResolution: "node"\`, which TypeScript 7 removed, so type-aware \`vp lint\` and \`vp check\` report an error. Migration kept it because \`"bundler"\` needs TypeScript 5 and, before TypeScript 6, an ES \`module\`.`,
        report,
      );
      continue;
    }
    const text = fs.readFileSync(filePath, 'utf8');
    const optionPath = ['compilerOptions', 'moduleResolution'];
    fs.writeFileSync(filePath, applyJsoncEdit(text, optionPath, 'bundler', {}));
    if (report) {
      report.removedConfigCount++;
    }
  }
}

export function rewriteTsconfigTypes(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
  workspace?: TsconfigWorkspace,
): boolean {
  let changed = false;
  const keepTsdown = keepsTsdown(projectPath);
  const files = findTypeConfigs(projectPath, workspace);
  for (const filePath of files) {
    if (rewriteTypesInTsconfig(filePath, keepTsdown)) {
      changed = true;
      if (report) {
        report.removedConfigCount++;
      }
      if (!silent) {
        promptLog.success(`✔ Rewrote types in ${displayRelative(filePath)}`);
      }
    }
  }
  return changed;
}

export function hasTsconfigTypesToRewrite(
  projectPath: string,
  workspace?: TsconfigWorkspace,
): boolean {
  const keepTsdown = keepsTsdown(projectPath);
  return findTypeConfigs(projectPath, workspace).some((filePath) =>
    hasTypesToRewriteInTsconfig(filePath, keepTsdown),
  );
}
