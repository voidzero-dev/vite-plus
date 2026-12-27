import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { ParseError } from 'jsonc-parser';
import { parse as parseJsonc } from 'jsonc-parser';
import type { OxlintConfig } from 'oxlint';

import { analyzeMigrationSource, ResolverFactory } from '../../../binding/index.js';
import { isJsonObject, isObjectValue } from '../../utils/json-value.ts';
import type { JsonValue, JsonObject } from '../../utils/json.ts';
import { detectOxlintConfig } from '../detector.ts';
import { ensureSvelteRuneGlobals } from '../migrator.ts';
import type { OxlintConfigFile, OxlintModulePlan, PreparedOxlintConfigs } from './shared.ts';
import { findPackageDir, OXLINT_OWNER_CONFIG_KEYS } from './shared.ts';

interface OxlintConfigCache {
  sources: Map<string, JsonObject>;
  files: Map<string, OxlintConfigFile>;
}

function createConfigCache(): OxlintConfigCache {
  return {
    sources: new Map(),
    files: new Map(),
  };
}

/** Read the inheritance graph before migration removes any workspace configs. */
export function resolveOxlintConfigExtends(
  configPath: string,
  cache = createConfigCache(),
  stack: Array<string> = [],
): OxlintConfigFile {
  // Windows collapses parent components before following directory junctions.
  // POSIX follows the directory link first, so its physical parent is the context.
  const filename =
    process.platform === 'win32' ? path.resolve(configPath) : configPathInRealDirectory(configPath);
  const sourcePath = fs.realpathSync(filename);
  if (stack.includes(sourcePath)) {
    throw new Error(`Circular Oxlint extends: ${[...stack, sourcePath].join(' -> ')}`);
  }
  const cached = cache.files.get(filename);
  if (cached) {
    return cached;
  }
  let source = cache.sources.get(sourcePath);
  if (!source) {
    const errors: Array<ParseError> = [];
    const parsed: unknown = parseJsonc(fs.readFileSync(sourcePath, 'utf8'), errors, {
      allowTrailingComma: true,
    });
    if (errors.length > 0 || !isJsonObject(parsed)) {
      throw new Error(`Invalid Oxlint JSON config: ${filename}`);
    }
    source = parsed;
    cache.sources.set(sourcePath, source);
  }
  // Parsing is shared by source identity, but relative paths belong to each declaring config.
  const config = structuredClone(source);
  delete config.$schema;
  const inherited = config.extends;
  if (
    inherited !== undefined &&
    (!Array.isArray(inherited) || !inherited.every((entry) => typeof entry === 'string'))
  ) {
    throw new Error(`Expected an array of file paths in ${filename}: extends`);
  }
  const extendsPaths = (inherited ?? []).map((entry) =>
    path.resolve(path.dirname(filename), entry),
  );
  const children = extendsPaths.map((childPath) => {
    const child = resolveOxlintConfigExtends(childPath, cache, [...stack, sourcePath]);
    child.shared = true;
    return child;
  });
  const file: OxlintConfigFile = {
    filename,
    config:
      inherited === undefined
        ? config
        : { ...config, extends: children.map((child) => child.config) },
    extends: children,
    extendsPaths,
  };
  cache.files.set(filename, file);
  return file;
}

export function prepareOxlintConfigs(projectPaths: Array<string>): PreparedOxlintConfigs {
  const configs: PreparedOxlintConfigs['configs'] = new Map();
  const cache = createConfigCache();
  for (const projectPath of projectPaths) {
    const filename = detectOxlintConfig(projectPath);
    if (!filename) {
      continue;
    }
    const configPath = path.join(projectPath, filename);
    try {
      configs.set(configPath, { file: resolveOxlintConfigExtends(configPath, cache) });
    } catch (error) {
      configs.set(configPath, error instanceof Error ? error : new Error(String(error)));
    }
  }
  // An owner must also import its source when another consumer reaches it through an alias.
  const sharedSources = new Set(
    [...cache.files.values()].flatMap((file) =>
      file.shared ? [fs.realpathSync(file.filename)] : [],
    ),
  );
  // An unreadable consumer can still refer to any workspace's own config.
  // Keep those owners in modules so a later repair cannot create an inline copy.
  if ([...configs.values()].some((migration) => migration instanceof Error)) {
    for (const [filename, migration] of configs) {
      if (!(migration instanceof Error)) {
        sharedSources.add(fs.realpathSync(filename));
      }
    }
  }
  for (const file of cache.files.values()) {
    if (sharedSources.has(fs.realpathSync(file.filename))) {
      file.shared = true;
    }
  }
  return { configs };
}

/** Add a config and all files that it extends to `target`. */
export function collectConfigFiles(file: OxlintConfigFile, target: Set<OxlintConfigFile>): void {
  if (target.has(file)) {
    return;
  }
  target.add(file);
  for (const child of file.extends) {
    collectConfigFiles(child, target);
  }
}

/** The real paths of all workspace configs and of the JSON files that they extend. */
export function oxlintGraphPaths({ configs }: PreparedOxlintConfigs): ReadonlySet<string> {
  const files = new Set<OxlintConfigFile>();
  for (const migration of configs.values()) {
    if (!(migration instanceof Error)) {
      collectConfigFiles(migration.file, files);
    }
  }
  return new Set(
    [...configs.keys(), ...Array.from(files, (file) => file.filename)].map((filename) =>
      fs.realpathSync(filename),
    ),
  );
}

function workspacePath(filename: string, workspaceRoot: string): string {
  return path.relative(workspaceRoot, filename).split(path.sep).join('/');
}

function mergedConfigComment(filename: string, workspaceRoot: string): string {
  return `// vp migrate: merged ${encodeURIComponent(workspacePath(filename, workspaceRoot))}`;
}

function isMergedConfigMarker(line: string, filename: string, workspaceRoot: string): boolean {
  const comment = mergedConfigComment(filename, workspaceRoot);
  return line.trim() === `${comment}.` || line.trim().startsWith(`${comment} (`);
}

/** Whether an earlier run merged the config, even if the config has other settings now. */
export function hasMergedConfigMarker(
  viteConfigSource: string,
  filename: string,
  workspaceRoot: string,
): boolean {
  return viteConfigSource
    .split('\n')
    .some((line) => isMergedConfigMarker(line, filename, workspaceRoot));
}

export function removeMergedConfigMarker(
  viteConfigSource: string,
  filename: string,
  workspaceRoot: string,
): string {
  return viteConfigSource
    .split('\n')
    .filter((line) => !isMergedConfigMarker(line, filename, workspaceRoot))
    .join('\n');
}

/** Identify a completed merge of an Oxfmt config. Later runs compare its settings directly. */
export function oxfmtMigrationMarker(filename: string, workspaceRoot: string): string {
  return `${mergedConfigComment(filename, workspaceRoot)}.`;
}

/** Identify a completed merge by its original workspace path and JSON graph. */
export function oxlintMigrationMarker(
  filename: string,
  root: OxlintConfigFile,
  workspaceRoot: string,
): string {
  const relative = (file: string) => workspacePath(file, workspaceRoot);
  const files = new Set<OxlintConfigFile>();
  collectConfigFiles(root, files);
  const inputs: Array<unknown> = [relative(filename)];
  for (const file of files) {
    const config = { ...file.config };
    delete config.extends;
    inputs.push([relative(file.filename), config, file.extendsPaths.map(relative)]);
  }
  const serialized = JSON.stringify(inputs, (_key, value: JsonValue) => {
    if (isObjectValue(value)) {
      return Object.fromEntries(
        Object.keys(value)
          .toSorted()
          .map((key) => [key, value[key]]),
      );
    }
    return value;
  });
  const digest = createHash('sha256').update(serialized).digest('hex').slice(0, 32);
  return `${mergedConfigComment(filename, workspaceRoot)} (${digest}).`;
}

export function configPathInRealDirectory(filename: string): string {
  return path.join(fs.realpathSync(path.dirname(filename)), path.basename(filename));
}

/** Retain each link in a chain, without conflating independent aliases of its target. */
export function retainConfigPath(filename: string, retained: Set<string>): void {
  filename = configPathInRealDirectory(filename);
  while (!retained.has(filename)) {
    retained.add(filename);
    if (!fs.lstatSync(filename).isSymbolicLink()) {
      return;
    }
    filename = configPathInRealDirectory(
      path.resolve(path.dirname(filename), fs.readlinkSync(filename)),
    );
  }
}

/** Retained JSON consumers still need their full inheritance graph on disk. */
export function removeMigratedOxlintConfigs(
  { configs }: PreparedOxlintConfigs,
  referenced: ReadonlySet<string>,
): boolean {
  const files = new Set<OxlintConfigFile>();
  const retained = new Set<OxlintConfigFile>();
  const retainedPaths = new Set<string>();
  const removableSources = new Set<string>();
  const removalCandidates = new Set<string>();
  for (const [filename, migration] of configs) {
    // An unreadable graph can contain references we could not discover.
    // Preserve all candidates rather than break that consumer's fallback.
    if (migration instanceof Error) {
      return false;
    }
    const { file, migrated } = migration;
    collectConfigFiles(file, files);
    if (!migrated || referenced.has(filename)) {
      retainConfigPath(filename, retainedPaths);
      collectConfigFiles(file, retained);
      continue;
    }
    removalCandidates.add(filename);
    // Unlinking a workspace symlink leaves its shared JSON target on disk.
    if (!fs.lstatSync(filename).isSymbolicLink()) {
      removableSources.add(fs.realpathSync(filename));
    }
  }
  const removablePaths = new Set(Array.from(removalCandidates, configPathInRealDirectory));
  const cache = createConfigCache();
  try {
    for (const file of files) {
      const sourcePath = fs.realpathSync(file.filename);
      const survivingAlias =
        fs.lstatSync(file.filename).isSymbolicLink() &&
        !removablePaths.has(configPathInRealDirectory(file.filename));
      if (survivingAlias) {
        collectConfigFiles(file, retained);
      }
      if (survivingAlias || !removableSources.has(sourcePath)) {
        // A symlink target can resolve different dependencies from its aliases.
        const source = resolveOxlintConfigExtends(sourcePath, cache);
        collectConfigFiles(source, retained);
        collectConfigFiles(source, files);
      }
    }
  } catch {
    // Keep all JSON paths when a remaining source's dependencies cannot be determined.
    return false;
  }
  for (const file of retained) {
    retainConfigPath(file.filename, retainedPaths);
    for (const filename of file.extendsPaths) {
      retainConfigPath(filename, retainedPaths);
    }
  }
  let removed = false;
  for (const filename of removalCandidates) {
    if (!retainedPaths.has(configPathInRealDirectory(filename))) {
      fs.unlinkSync(filename);
      removed = true;
    }
  }
  return removed;
}

function relativeImport(from: string, to: string): string {
  const relative = path.relative(path.dirname(from), to).split(path.sep).join('/');
  if (path.isAbsolute(relative)) {
    throw new Error(`Cannot import an Oxlint config across drives: ${to}`);
  }
  // Vite treats `?` as a query delimiter; TypeScript treats literal `\` as a separator.
  // Percent-encoding also breaks resolution of otherwise valid paths such as `#`.
  const unsupported = ['?', '\\'].find((character) => relative.includes(character));
  if (unsupported) {
    throw new Error(
      `Cannot import a shared Oxlint config whose relative path contains ${JSON.stringify(unsupported)}: ${to}`,
    );
  }
  // Vite and TypeScript resolve .js imports to .ts source files.
  // This also works with NodeNext without changing allowImportingTsExtensions.
  const specifier = relative.replace(/\.ts$/, '.js');
  return specifier.startsWith('../') ? specifier : `./${specifier}`;
}

function printConfig(
  config: OxlintConfig,
  inheritedNames: Array<string>,
  {
    pluginExpression,
    ownerConfigName,
  }: {
    pluginExpression?: (specifier: string) => string;
    ownerConfigName?: string;
  } = {},
): string {
  function printPlugin(entry: NonNullable<OxlintConfig['jsPlugins']>[number]): string {
    const specifier = typeof entry === 'string' ? entry : entry.specifier;
    const expression = pluginExpression?.(specifier) ?? JSON.stringify(specifier);
    return typeof entry === 'string'
      ? expression
      : `{ "name": ${JSON.stringify(entry.name)}, "specifier": ${expression} }`;
  }
  const properties = Object.entries(config).map(([key, value]) => {
    let code: string;
    if (key === 'extends') {
      code = `[${inheritedNames.join(', ')}]`;
    } else if (ownerConfigName && OXLINT_OWNER_CONFIG_KEYS.has(key)) {
      code = `${ownerConfigName}.${key}`;
    } else if (key === 'jsPlugins' && Array.isArray(config.jsPlugins)) {
      code = `[${config.jsPlugins.map(printPlugin).join(', ')}]`;
    } else if (key === 'overrides' && config.overrides) {
      code = `[${config.overrides.map((override) => printConfig(override, [], { pluginExpression })).join(',\n')}]`;
    } else {
      code = JSON.stringify(value, null, 2);
    }
    return `  ${JSON.stringify(key)}: ${code.replaceAll('\n', '\n  ')}`;
  });
  return `{\n${properties.join(',\n')}\n}`;
}

function isRelativePluginPath(specifier: string): boolean {
  return /^\.{1,2}(?:[/\\]|$)/.test(specifier);
}

function moduleProvenance(file: OxlintConfigFile): string {
  const sourcePath = fs.realpathSync(file.filename);
  const hasRelativePlugins = [file.config, ...(file.config.overrides ?? [])].some((layer) =>
    layer.jsPlugins?.some((entry) =>
      isRelativePluginPath(typeof entry === 'string' ? entry : entry.specifier),
    ),
  );
  const contextPath = file.extends.length || hasRelativePlugins ? file.filename : sourcePath;
  const relative = path.relative(path.dirname(sourcePath), contextPath).split(path.sep).join('/');
  return `// Generated by vp migrate from ${encodeURIComponent(relative)}.`;
}

function generatedModulePath(file: OxlintConfigFile): string {
  return fs.realpathSync(file.filename).replace(/\.jsonc?$/i, '') + '.ts';
}

function isReusableModule(file: OxlintConfigFile, filename: string): boolean {
  return (
    !fs.existsSync(filename.replace(/\.ts$/, '.js')) &&
    fs.existsSync(filename) &&
    fs.readFileSync(filename, 'utf8').split(/\r?\n/, 1)[0] === moduleProvenance(file)
  );
}

/** Generate portable shared modules, leaving their plugins in their original layers. */
export function prepareOxlintConfigModules(
  root: OxlintConfigFile,
  config: OxlintConfig,
  viteConfigPath: string,
  workspaceRoot: string,
  sanitize: (file: OxlintConfigFile, config: OxlintConfig) => void,
): OxlintModulePlan {
  // The check before the merge can run without a Vite config, which the merge then creates.
  const hasViteConfig = fs.existsSync(viteConfigPath);
  viteConfigPath = hasViteConfig
    ? fs.realpathSync(viteConfigPath)
    : path.join(fs.realpathSync(path.dirname(viteConfigPath)), path.basename(viteConfigPath));
  const viteConfigDir = path.dirname(viteConfigPath);
  const source = hasViteConfig ? fs.readFileSync(viteConfigPath, 'utf8') : 'export default {};';
  const names = new Set<string>();
  const analysis: unknown = JSON.parse(
    analyzeMigrationSource(viteConfigPath, source),
    (key, value: unknown) => {
      if (key === 'name' && typeof value === 'string') {
        names.add(value);
      }
      return value;
    },
  );
  const ast =
    isJsonObject(analysis) && isObjectValue(analysis.ast) && isObjectValue(analysis.ast.node)
      ? analysis.ast.node
      : undefined;
  if (
    /\.c[jt]s$/.test(viteConfigPath) ||
    !Array.isArray(ast?.body) ||
    !ast.body.some((node) => isObjectValue(node) && node.type === 'ExportDefaultDeclaration')
  ) {
    throw new Error('Shared Oxlint configs require a Vite config with an ESM default export');
  }
  const modules: OxlintModulePlan['modules'] = new Map();
  const boundary = fs.realpathSync(workspaceRoot);
  let resolver: ResolverFactory | undefined;

  const importedFiles = root.shared ? [root] : root.extends;
  const files = new Set<OxlintConfigFile>();
  for (const file of importedFiles) {
    collectConfigFiles(file, files);
  }
  for (const file of files) {
    const relative = path.relative(boundary, fs.realpathSync(file.filename));
    if (
      path.isAbsolute(relative) ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      relative.split(path.sep).includes('node_modules')
    ) {
      throw new Error(
        `Shared Oxlint config is outside the project or in node_modules: ${file.filename}`,
      );
    }
    const configDir = path.dirname(file.filename);
    for (const layer of [file.config, ...(file.config.overrides ?? [])]) {
      for (const entry of layer.jsPlugins ?? []) {
        const specifier = typeof entry === 'string' ? entry : entry.specifier;
        if (
          isRelativePluginPath(specifier) ||
          path.isAbsolute(specifier) ||
          configDir === viteConfigDir
        ) {
          continue;
        }
        resolver ??= new ResolverFactory({ conditionNames: ['module-sync', 'node', 'import'] });
        const original = resolver.sync(configDir, specifier);
        const migrated = resolver.sync(viteConfigDir, specifier);
        // The target can be missing before an install or a build, but a `#` specifier
        // always uses the closest package.json.
        const resolvesDifferently = original.path
          ? original.path !== migrated.path
          : specifier.startsWith('#') &&
            findPackageDir(configDir) !== findPackageDir(viteConfigDir);
        if (resolvesDifferently) {
          throw new Error(
            `JS plugin "${specifier}" in ${file.filename} resolves differently from the Vite config directory; migrate this plugin manually`,
          );
        }
      }
    }
  }

  function generate(file: OxlintConfigFile, sourceConfig: OxlintConfig): string {
    const filename = generatedModulePath(file);
    const existing = modules.get(filename);
    if (existing && moduleProvenance(existing.file) !== moduleProvenance(file)) {
      throw new Error(`Multiple Oxlint configs would create ${filename}`);
    }
    if (file.modulePath) {
      return file.modulePath;
    }
    if (existing) {
      return filename;
    }
    const runtimePath = filename.replace(/\.ts$/, '.js');
    if (isReusableModule(file, filename)) {
      // Reuse earlier output, including user edits, without rewriting it.
      file.modulePath = filename;
      return filename;
    }
    if (fs.existsSync(filename) || fs.existsSync(runtimePath)) {
      throw new Error(
        `Cannot create shared Oxlint config because ${filename} or ${runtimePath} already exists`,
      );
    }
    const module = { file, content: '' };
    modules.set(filename, module);
    const imports = ['import type { OxlintConfig } from "vite-plus/lint";'];
    const inherited = file.extends.map((child, index) => {
      const name = `oxlintConfig${index + 1}`;
      imports.push(
        `import ${name} from ${JSON.stringify(relativeImport(filename, generate(child, sourceConfig.extends?.[index] ?? child.config)))};`,
      );
      return name;
    });
    let needsFileUrl = false;
    function pluginExpression(specifier: string): string {
      if (!isRelativePluginPath(specifier)) {
        return JSON.stringify(specifier);
      }
      needsFileUrl = true;
      const pluginPath = path.resolve(path.dirname(file.filename), specifier);
      const relative = path.relative(path.dirname(filename), pluginPath);
      const encoded = relative.split(path.sep).map(encodeURIComponent).join('/');
      const url = encoded.startsWith('../') ? encoded : `./${encoded}`;
      return `fileURLToPath(new URL(${JSON.stringify(url)}, import.meta.url))`;
    }
    const config = structuredClone(sourceConfig);
    sanitize(file, config);
    ensureSvelteRuneGlobals(config);
    const body = printConfig(config, inherited, { pluginExpression });
    if (needsFileUrl) {
      imports.unshift('import { fileURLToPath } from "node:url";');
    }
    module.content = `${moduleProvenance(file)}\n${imports.join('\n')}\n\nexport default ${body} satisfies OxlintConfig;\n`;
    return filename;
  }

  const imports: Array<string> = [];
  let nextName = 1;
  const inherited = importedFiles.map((file, index) => {
    let name: string;
    do {
      name = `oxlintConfig${nextName++}`;
    } while (names.has(name));
    names.add(name);
    imports.push(
      `import ${name} from ${JSON.stringify(relativeImport(viteConfigPath, generate(file, config.extends?.[index] ?? file.config)))};`,
    );
    return name;
  });
  return {
    configContent: printConfig(config, inherited, {
      ownerConfigName: root.shared ? inherited[0] : undefined,
    }),
    imports,
    modules,
  };
}
