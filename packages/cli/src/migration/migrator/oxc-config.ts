import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type {
  ExportAllDeclaration,
  ExportNamedDeclaration,
  ImportDeclaration,
  Node,
  StringLiteral,
} from '@oxc-project/types';
import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';

import { parseLiteralCommands, ResolverFactory } from '../../../binding/index.js';
import {
  createDefaultVitePlusLintConfig,
  VITE_PLUS_OXLINT_PLUGIN_SPECIFIER,
} from '../../oxlint-plugin-config.ts';
import { BASEURL_TSCONFIG_WARNING, VITE_PLUS_NAME } from '../../utils/constants.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { isJsonObject } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { editJsonFile } from '../../utils/json.ts';
import { readNearestPackageJson } from '../../utils/package.ts';
import { displayRelative } from '../../utils/path.ts';
import type { TypeScriptModules } from '../../utils/tsconfig.ts';
import {
  findImportProblem,
  hasBaseUrlInTsconfig,
  includeInCompositeProjects,
} from '../../utils/tsconfig.ts';
import { isString, objectProperty, parseSource, propertyName } from '../ast-utils.ts';
import { hasConfigBlock, moveAfterSpreads } from '../config-spread.ts';
import type { ConfigFiles } from '../detector.ts';
import {
  detectConfigs,
  OXFMT_JSON_CONFIG_FILES,
  OXFMT_MODULE_CONFIG_FILES,
  OXLINT_JSON_CONFIG_FILES,
  OXLINT_MODULE_CONFIG_FILES,
} from '../detector.ts';
import {
  appendRouteTreeIgnores,
  canAddConfigBlock,
  canMergeOxcConfig,
  collectProjectDependencyNames,
  defaultFmtIgnorePatterns,
  ensureViteConfig,
  findConfigArgs,
  getExistingOxcConfigPreserveReason,
  getWorkspaceProjectPaths,
  hasOnlyInjectedDefaults,
  hasPendingOxlintMarker,
  mergeConfigExpression,
  prepareOxlintConfigs,
  prependConfigLines,
  readInjectedDefaults,
  tryConfigImports,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import { importedName, SourceEditor } from '../vitest-v5/ast.ts';
import type { KeptOxcTools, OxcMerges, PreparedOxlintConfigs } from './shared.ts';
import { packageDeclaresRuntimeDependency, warnMigration } from './shared.ts';

const OXC_TOOLS = [
  {
    name: 'oxlint',
    configKey: 'lint',
    typeName: 'OxlintConfig',
    jsonConfig: 'oxlintConfig',
    moduleConfig: 'oxlintModuleConfig',
    jsonFiles: OXLINT_JSON_CONFIG_FILES,
    moduleFiles: OXLINT_MODULE_CONFIG_FILES,
  },
  {
    name: 'oxfmt',
    configKey: 'fmt',
    typeName: 'OxfmtConfig',
    jsonConfig: 'oxfmtConfig',
    moduleConfig: 'oxfmtModuleConfig',
    jsonFiles: OXFMT_JSON_CONFIG_FILES,
    moduleFiles: OXFMT_MODULE_CONFIG_FILES,
  },
] as const;
type OxcTool = (typeof OXC_TOOLS)[number];

const JAVASCRIPT_FILE_RE = /\.[cm]?js$/;

/** An `oxlint.config.ts` or `oxfmt.config.ts` that no Vite config uses yet. */
type OxcConfigPlan =
  /** Why migration leaves the file alone. */
  | { problem: string }
  | {
      tool: OxcTool;
      file: string;
      needsEsm: boolean;
      config: ConfigModule;
      /** The files that the Vite config starts to import. */
      modules: TypeScriptModules;
      /** The default block of an earlier migration, which the connection replaces. */
      defaults: ReturnType<typeof readInjectedDefaults>;
    };

/** `vp lint` and `vp fmt` read only `vite.config.*`, so each file must be imported there. */
function planOxcConfig(
  projectPath: string,
  configs: ConfigFiles,
  tool: OxcTool,
  rootDir = projectPath,
): OxcConfigPlan | undefined {
  const filename = configs[tool.moduleConfig];
  // A package that runs the tool itself still needs a config that the tool accepts.
  if (!filename || packageDeclaresRuntimeDependency(projectPath, tool.name)) {
    return undefined;
  }
  const file = path.join(projectPath, filename);
  const { viteConfig = 'vite.config.ts' } = configs;
  let defaults: ReturnType<typeof readInjectedDefaults>;
  if (configs.viteConfig) {
    const viteConfigPath = path.join(projectPath, viteConfig);
    if (isConnected(viteConfigPath, filename)) {
      return undefined;
    }
    if (hasConfigBlock(viteConfigPath, tool.configKey)) {
      defaults = readInjectedDefaults(viteConfigPath, tool.configKey);
      if (!defaults) {
        return {
          problem: `Preserved ${displayRelative(file)} because ${viteConfig} already has a ${tool.configKey} config. Merge it manually.`,
        };
      }
    }
    if (
      !hasDefaultExport(viteConfigPath) ||
      !canAddConfigBlock(viteConfigPath, tool.configKey, !!defaults)
    ) {
      return { problem: manualConnection(file, viteConfig, tool) };
    }
  }
  const needsEsm = needsEsModules(file);
  if (configs.viteConfig && needsEsm && isCommonJs(path.join(projectPath, viteConfig))) {
    return {
      problem: `\`vp ${tool.configKey}\` does not read ${displayRelative(file)}. That file needs ES modules, but ${viteConfig} is CommonJS. Rename ${viteConfig} to vite.config.mts, then import the file there as the ${tool.configKey} config.`,
    };
  }
  const config = convertConfigModule(file, tool);
  if (!config) {
    return { problem: manualConnection(file, viteConfig, tool) };
  }
  const modules = readTypeScriptModules(file);
  const problem = describeImportProblem(
    [projectPath, rootDir],
    path.join(projectPath, viteConfig),
    { file, modules, configKey: tool.configKey },
  );
  if (problem) {
    return { problem };
  }
  return { tool, file, needsEsm, config, modules, defaults };
}

/** Why a Vite config must not import this config, if a TypeScript project would then fail. */
export function describeImportProblem(
  packageDirs: ReadonlyArray<string>,
  viteConfigPath: string,
  { file, modules, configKey }: { file: string; modules: TypeScriptModules; configKey: string },
): string | undefined {
  const failure = findImportProblem(packageDirs, viteConfigPath, modules);
  if (!failure) {
    return undefined;
  }
  const viteConfig = path.basename(viteConfigPath);
  const tsconfig = displayRelative(failure.tsconfigPath);
  return `\`vp ${configKey}\` does not read ${displayRelative(file)}. If ${viteConfig} imported it, the TypeScript project ${tsconfig} would report ${failure.reason}. Change that project, then import the file in ${viteConfig} as the ${configKey} config.`;
}

function manualConnection(file: string, viteConfig: string, tool: OxcTool): string {
  return `\`vp ${tool.configKey}\` does not read ${displayRelative(file)}, and migration could not add it to ${viteConfig}. Import it there as the ${tool.configKey} config.`;
}

function createResolver(condition: 'import' | 'require'): ResolverFactory {
  return new ResolverFactory({
    extensions: ['.ts', '.mts', '.js', '.mjs', '.json'],
    extensionAlias: {
      '.js': ['.ts', '.js'],
      '.mjs': ['.mts', '.mjs'],
      '.cjs': ['.cts', '.cjs'],
    },
    conditionNames: ['node', condition, 'module-sync', 'default'],
  });
}

/** Read the config and the local files that it imports. */
function readLocalModules(
  config: string,
  includeTypes: boolean,
  onModule: (editor: SourceEditor, packageImports: Array<ImportSource>) => void,
): Set<string> {
  const resolver = createResolver('import');
  const files = new Set([fs.realpathSync(config)]);
  for (const file of files) {
    let editor: SourceEditor;
    try {
      editor = new SourceEditor(file, fs.readFileSync(file, 'utf8'));
    } catch {
      // JSON
      continue;
    }
    const packageImports: Array<ImportSource> = [];
    for (const node of editor.ast.body) {
      if (!isImportSource(node) || (!includeTypes && isTypeOnly(node))) {
        continue;
      }
      const target = resolver.sync(path.dirname(file), node.source.value).path;
      // Vite bundles these two forms into the config and loads the others with Node.js.
      if (target && /^[.#]/.test(node.source.value)) {
        files.add(target);
      } else if (target) {
        packageImports.push(node);
      }
    }
    onModule(editor, packageImports);
  }
  return files;
}

/** The TypeScript and JSON files that a file starts to import if it imports this config. */
export function readTypeScriptModules(config: string): TypeScriptModules {
  const extensionImports = new Map<string, string>();
  const files = readLocalModules(config, true, ({ ast, file }) => {
    // TypeScript accepts any extension if the whole statement imports or exports types.
    const node = ast.body.find(
      (node) =>
        isImportSource(node) &&
        (node.type === 'ImportDeclaration' ? node.importKind : node.exportKind) !== 'type' &&
        /^[.#].*\.[cm]?ts$/.test(node.source.value),
    );
    if (node && isImportSource(node)) {
      extensionImports.set(file, node.source.value);
    }
  });
  const modules = new Map<string, string | undefined>();
  for (const file of files) {
    if (/\.(?:[cm]?ts|json)$/.test(file)) {
      modules.set(file, extensionImports.get(file));
    }
  }
  return modules;
}

/**
 * Whether a CommonJS Vite config can fail to load this config. When in doubt, this returns true,
 * because a preset that loads as an empty object would drop its rules without an error.
 */
function needsEsModules(config: string): boolean {
  const resolver = createResolver('require');
  let result = false;
  readLocalModules(config, false, (editor, packageImports) => {
    editor.visit({
      AwaitExpression: (node) => {
        result ||= !isInFunction(editor, node);
      },
      ForOfStatement: (node) => {
        result ||= node.await && !isInFunction(editor, node);
      },
      MemberExpression: ({ object, property }) => {
        result ||= object.type === 'MetaProperty' && propertyName(property) === 'resolve';
      },
    });
    for (const node of packageImports) {
      result ||=
        !resolver.sync(path.dirname(editor.file), node.source.value).path ||
        // As in Node.js, `require()` gives an `.mts` file the namespace of an ES module.
        (usesDefault(node) && !isCommonJs(editor.file));
    }
  });
  return result;
}

type ImportSource = (ImportDeclaration | ExportNamedDeclaration | ExportAllDeclaration) & {
  source: StringLiteral;
};

function isImportSource(node: Node): node is ImportSource {
  return (
    node.type === 'ImportDeclaration' ||
    node.type === 'ExportAllDeclaration' ||
    (node.type === 'ExportNamedDeclaration' && node.source !== null)
  );
}

/** Whether the statement gives access to the default export. */
function usesDefault(node: ImportSource): boolean {
  if (node.type === 'ExportAllDeclaration') {
    return node.exported !== null;
  }
  return node.specifiers.some(
    (specifier) =>
      specifier.type === 'ImportDefaultSpecifier' ||
      specifier.type === 'ImportNamespaceSpecifier' ||
      propertyName(specifier.type === 'ImportSpecifier' ? specifier.imported : specifier.local) ===
        'default',
  );
}

function isTypeOnly(node: ImportSource): boolean {
  if (node.type === 'ImportDeclaration') {
    const { importKind, specifiers } = node;
    return importKind === 'type' || (specifiers.length > 0 && specifiers.every(isTypeSpecifier));
  }
  return (
    node.exportKind === 'type' ||
    (node.type === 'ExportNamedDeclaration' &&
      node.specifiers.length > 0 &&
      node.specifiers.every(({ exportKind }) => exportKind === 'type'))
  );
}

function isInFunction(editor: SourceEditor, node: Node): boolean {
  let parent = editor.parent(node);
  while (parent && !parent.type.includes('Function')) {
    parent = editor.parent(parent);
  }
  return !!parent;
}

/**
 * Create `vite.config.mts` if an Oxc config needs ES modules and `vite.config.ts` would be
 * CommonJS. Call this before a step that creates `vite.config.ts`.
 */
export function createEsmViteConfig(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
): void {
  const configs = detectConfigs(projectPath);
  if (configs.viteConfig || !isCommonJs(path.join(projectPath, 'vite.config.ts'))) {
    return;
  }
  const plans = OXC_TOOLS.map((tool) => planOxcConfig(projectPath, configs, tool));
  if (plans.some((plan) => plan && 'needsEsm' in plan && plan.needsEsm)) {
    ensureViteConfig(projectPath, configs, silent, report, { filename: 'vite.config.mts' });
  }
}

/** Whether Vite and TypeScript treat this file as CommonJS. */
function isCommonJs(file: string): boolean {
  const extension = /\.([cm])[jt]s$/.exec(file)?.[1];
  return extension
    ? extension === 'c'
    : readNearestPackageJson(path.dirname(file))?.type !== 'module';
}

/** Whether the Vite config imports the Oxc config next to it. */
function isConnected(viteConfigPath: string, filename: string): boolean {
  const basename = filename.replace(/\.m?ts$/, '');
  const specifiers = [filename, filename.replace(/ts$/, 'js'), basename].map((name) => `./${name}`);
  const source = fs.readFileSync(viteConfigPath, 'utf8');
  return tryConfigImports(viteConfigPath, source, specifiers).length > 0;
}

// An import declaration is a syntax error in a CommonJS config.
function hasDefaultExport(viteConfigPath: string): boolean {
  try {
    return parseSource(viteConfigPath, fs.readFileSync(viteConfigPath, 'utf8')).program.body.some(
      (statement) => statement.type === 'ExportDefaultDeclaration',
    );
  } catch {
    return false;
  }
}

/**
 * Import `oxlint.config.ts` and `oxfmt.config.ts` from the `vite.config.*` of each project and
 * return whether a file changed. Call this before `collectRetainedImportDependencies`: a
 * connected config no longer imports `defineConfig` from the tool.
 */
export function connectOxcConfigs(
  projectPaths: ReadonlyArray<string>,
  silent = false,
  report?: MigrationReport,
): boolean {
  let changed = false;
  const [rootDir] = projectPaths;
  for (const projectPath of projectPaths) {
    createEsmViteConfig(projectPath, silent, report);
    const configs = detectConfigs(projectPath);
    for (const tool of OXC_TOOLS) {
      const plan = planOxcConfig(projectPath, configs, tool, rootDir);
      if (!plan) {
        continue;
      }
      if ('problem' in plan) {
        warnMigration(plan.problem, report);
      } else if (connectOxcConfig(projectPath, configs, plan, silent, report)) {
        includeInCompositeProjects(
          [projectPath, rootDir],
          path.join(projectPath, detectConfigs(projectPath).viteConfig ?? 'vite.config.ts'),
          plan.modules,
        );
        changed = true;
      }
    }
  }
  return changed;
}

function connectOxcConfig(
  projectPath: string,
  configs: ConfigFiles,
  { tool, file, config, defaults }: Exclude<OxcConfigPlan, { problem: string }>,
  silent: boolean,
  report?: MigrationReport,
): boolean {
  const viteConfig = ensureViteConfig(projectPath, configs, silent, report);
  const viteConfigPath = path.join(projectPath, viteConfig);
  const editor = new SourceEditor(viteConfigPath, fs.readFileSync(viteConfigPath, 'utf8'));
  const module = editor.uniqueName(`${tool.name}Config`, true);
  // With `module: nodenext`, an ES module gets the wrong type for the default export of a
  // CommonJS `.ts` file.
  const typed = config.typed && (isCommonJs(viteConfigPath) || !isCommonJs(file));
  // The lint block reads fields that the config may not set, and an untyped config does not fit
  // the `fmt` block.
  const needsType = tool.configKey === 'lint' || !typed;
  const name = needsType ? editor.uniqueName(`${tool.configKey}Config`, true) : module;
  const block =
    tool.configKey === 'lint'
      ? printLintBlock(name, {
          hasPlugin: collectOxlintModuleStrings(projectPath).includes(
            VITE_PLUS_OXLINT_PLUGIN_SPECIFIER,
          ),
          canTypeCheck: canTypeCheck(projectPath, report),
        })
      : name;
  const result = mergeConfigExpression(projectPath, viteConfigPath, block, tool.configKey, {
    replace: defaults !== undefined,
  });
  let content: string | undefined;
  try {
    if (result.updated) {
      const merged = moveAfterSpreads(viteConfigPath, result.content, tool.configKey);
      const importLine = `import ${module} from '${configSpecifier(file)}';`;
      content = needsType
        ? bindTypedConfig(editor, merged, { importLine, module, name, typed, tool })
        : prependConfigLines(viteConfigPath, merged, [importLine]);
      parseSource(viteConfigPath, content);
    }
  } catch {
    // The merge matches text, and its result can have a syntax error.
    content = undefined;
  }
  if (content === undefined) {
    warnMigration(manualConnection(file, viteConfig, tool), report);
    return false;
  }
  fs.writeFileSync(viteConfigPath, content);
  fs.writeFileSync(file, config.content);
  const ignorePatterns = new Set(defaults?.ignorePatterns);
  if (tool.configKey === 'fmt') {
    const dependencies = collectProjectDependencyNames(projectPath).get(projectPath);
    defaultFmtIgnorePatterns(dependencies).forEach((pattern) => ignorePatterns.add(pattern));
  }
  if (ignorePatterns.size) {
    appendRouteTreeIgnores(viteConfigPath, tool.configKey, [...ignorePatterns]);
  }
  if (report) {
    report.mergedConfigCount++;
  }
  if (!silent) {
    promptLog.success(`✔ Imported ${displayRelative(file)} in ${displayRelative(viteConfigPath)}`);
  }
  return true;
}

function canTypeCheck(projectPath: string, report?: MigrationReport): boolean {
  if (hasBaseUrlInTsconfig(projectPath)) {
    warnMigration(BASEURL_TSCONFIG_WARNING, report);
    return false;
  }
  return true;
}

function printLintBlock(
  name: string,
  { hasPlugin, canTypeCheck }: { hasPlugin: boolean; canTypeCheck: boolean },
): string {
  const fields = [`...${name}`];
  if (canTypeCheck) {
    // Oxlint rejects `typeCheck` without `typeAware`.
    fields.push(
      `options: { typeAware: true, typeCheck: ${name}.options?.typeAware !== false, ...${name}.options }`,
    );
  }
  if (!hasPlugin) {
    const { rules = {} } = createDefaultVitePlusLintConfig();
    fields.push(
      `jsPlugins: [...(${name}.jsPlugins ?? []), { name: '${VITE_PLUS_NAME}', specifier: '${VITE_PLUS_OXLINT_PLUGIN_SPECIFIER}' }]`,
      `rules: { ${Object.keys(rules)
        .map((rule) => `'${rule}': 'error'`)
        .join(', ')}, ...${name}.rules }`,
    );
  }
  return `{\n${fields.map((field) => `  ${field},`).join('\n')}\n}`;
}

/**
 * Import the config and bind it to `name` with the full config type. The config file keeps its
 * exact type for other files that import it.
 */
function bindTypedConfig(
  original: SourceEditor,
  source: string,
  {
    importLine,
    module,
    name,
    typed,
    tool,
  }: { importLine: string; module: string; name: string; typed: boolean; tool: OxcTool },
): string {
  const lines = [importLine];
  let binding: string;
  if (JAVASCRIPT_FILE_RE.test(original.file)) {
    binding = `const ${name} = /** @type {import('${VITE_PLUS_NAME}/${tool.configKey}').${tool.typeName}} */ (${module});`;
  } else {
    let type = findTypeName(original, tool);
    if (!type) {
      type = original.uniqueName(tool.typeName, true);
      lines.unshift(printTypeImport(tool, type));
    }
    binding = typed
      ? `const ${name}: ${type} = ${module};`
      : `const ${name} = ${module} as unknown as ${type};`;
  }
  const content = prependConfigLines(original.file, source, lines);
  const { body } = parseSource(original.file, content).program;
  const end = Math.max(
    ...body.filter(({ type }) => type === 'ImportDeclaration').map((node) => node.end),
  );
  const lineEnd =
    end + (/^[^\S\n]*(?:\/\/[^\n]*)?(?=\n|$)/.exec(content.slice(end))?.[0].length ?? 0);
  return `${content.slice(0, lineEnd)}\n\n${binding}${content.slice(lineEnd)}`;
}

// TypeScript rejects a `.ts` specifier by default, and both TypeScript and Vite resolve `.js`
// to the `.ts` file. A real `.js` file with that name takes precedence.
function configSpecifier(file: string): string {
  const output = file.replace(/ts$/, 'js');
  return `./${path.basename(fs.existsSync(output) ? file : output)}`;
}

interface ConfigModule {
  content: string;
  /** Whether TypeScript knows that the default export is a config of the tool. */
  typed: boolean;
}

/**
 * Replace `defineConfig` from the tool, which the project no longer installs, with `satisfies`.
 * Both check the config and keep its exact type. Returns undefined for a file without a
 * default export.
 */
function convertConfigModule(file: string, tool: OxcTool): ConfigModule | undefined {
  const source = fs.readFileSync(file, 'utf8');
  try {
    const editor = new SourceEditor(file, source);
    const value = defaultExport(editor);
    if (!value) {
      return undefined;
    }
    const imports = editor.ast.body.filter(
      (node): node is ImportDeclaration =>
        node.type === 'ImportDeclaration' && node.source.value === tool.name,
    );
    const helper = imports.flatMap(({ specifiers }) => specifiers).find(isConfigHelper);
    const typed = isTypedConfig(editor, value, tool);
    const calls = helper && helperCalls(editor, helper.local);
    const type = findTypeName(editor, tool);
    const typeName = type ?? editor.uniqueName(tool.typeName, true);
    let usesType = false;
    for (const call of calls ?? []) {
      usesType = replaceHelperCall(editor, call, typeName) || usesType;
    }

    let missingType = usesType && !type;
    for (const node of imports) {
      const dropped = calls && node.specifiers.find((specifier) => specifier === helper);
      const kept = node.specifiers.filter((specifier) => specifier !== dropped);
      if (!node.specifiers.length || !(node.importKind === 'type' || kept.every(isTypeSpecifier))) {
        if (dropped) {
          removeSpecifier(editor, dropped);
        }
        continue;
      }
      if (dropped && !missingType && !kept.length) {
        const newline = /^\r?\n/.exec(source.slice(node.end))?.[0] ?? '';
        editor.edit(node.start, node.end + newline.length, '');
        continue;
      }
      if (node.importKind !== 'type') {
        editor.edit(node.start, node.start + 'import'.length, 'import type');
      }
      for (const specifier of kept) {
        const text = editor.text(specifier);
        const inline = /^type\s+/.exec(text)?.[0].length ?? 0;
        editor.edit(specifier.start, specifier.start + inline, '');
      }
      if (dropped && missingType) {
        editor.replace(dropped, printTypeSpecifier(tool, typeName));
        missingType = false;
      } else if (dropped) {
        removeSpecifier(editor, dropped);
      }
      editor.edit(
        node.source.start + 1,
        node.source.end - 1,
        `${VITE_PLUS_NAME}/${tool.configKey}`,
      );
    }

    const { content, findings } = editor.finish();
    if (findings.length) {
      return undefined;
    }
    const converted = missingType
      ? prependConfigLines(file, content, [printTypeImport(tool, typeName)])
      : content;
    parseSource(file, converted);
    return { content: converted, typed };
  } catch {
    return undefined;
  }
}

/** The value of the default export, or its specifier for a re-export. */
function defaultExport({ ast }: SourceEditor): Node | undefined {
  for (const node of ast.body) {
    if (node.type === 'ExportDefaultDeclaration') {
      return node.declaration;
    }
    if (node.type === 'ExportNamedDeclaration') {
      const specifier = node.specifiers.find(
        ({ exported }) => propertyName(exported) === 'default',
      );
      if (specifier) {
        return node.source ? specifier : specifier.local;
      }
    }
  }
  return undefined;
}

function isTypedConfig(editor: SourceEditor, exported: Node, tool: OxcTool): boolean {
  let value: Node | null = exported;
  const variable = editor.binding(exported)?.declaration;
  if (variable?.type === 'VariableDeclarator') {
    if (annotation(variable.id)) {
      return true;
    }
    value = variable.init;
  }
  switch (value?.type) {
    case 'TSSatisfiesExpression':
      return true;
    case 'TSAsExpression':
      return editor.text(value.typeAnnotation) !== 'const';
    case 'CallExpression':
      return importedName(editor, value.callee, new Set([tool.name])) === 'defineConfig';
    default:
      return false;
  }
}

function annotation(id: Node): Node | null | undefined {
  return id.type === 'Identifier' ? id.typeAnnotation : undefined;
}

type ImportedBinding = ImportDeclaration['specifiers'][number];

function isTypeSpecifier(specifier: ImportedBinding): boolean {
  return specifier.type === 'ImportSpecifier' && specifier.importKind === 'type';
}

function isConfigHelper(specifier: ImportedBinding): boolean {
  return (
    specifier.type === 'ImportSpecifier' &&
    specifier.importKind !== 'type' &&
    propertyName(specifier.imported) === 'defineConfig'
  );
}

/** Remove the specifier with its comma. A trailing comma before `}` is valid. */
function removeSpecifier(editor: SourceEditor, specifier: ImportedBinding): void {
  const comma = /^\s*,[^\S\n]*/.exec(editor.source.slice(specifier.end))?.[0].length ?? 0;
  editor.edit(specifier.start, specifier.end + comma, '');
}

function printTypeSpecifier(tool: OxcTool, name: string): string {
  return name === tool.typeName ? name : `${tool.typeName} as ${name}`;
}

function printTypeImport(tool: OxcTool, name: string): string {
  return `import type { ${printTypeSpecifier(tool, name)} } from '${VITE_PLUS_NAME}/${tool.configKey}';`;
}

/** The local name of the config type, if the file already imports it. */
function findTypeName(editor: SourceEditor, tool: OxcTool): string | undefined {
  const sources = new Set<string>([tool.name, `${VITE_PLUS_NAME}/${tool.configKey}`]);
  return editor.ast.body
    .filter((node) => node.type === 'ImportDeclaration')
    .filter(({ source }) => sources.has(source.value))
    .flatMap(({ specifiers }) => specifiers)
    .find(
      (specifier) =>
        specifier.type === 'ImportSpecifier' && propertyName(specifier.imported) === tool.typeName,
    )?.local.name;
}

interface HelperCall {
  call: Node;
  argument: Node;
}

/** All calls of the helper, or undefined if migration cannot replace one of its uses. */
function helperCalls(editor: SourceEditor, local: Node): Array<HelperCall> | undefined {
  const calls: Array<HelperCall> = [];
  for (const reference of editor.binding(local)?.references ?? []) {
    const call = editor.parent(reference);
    if (
      call?.type !== 'CallExpression' ||
      call.callee !== reference ||
      call.optional ||
      call.typeArguments ||
      call.arguments.length !== 1
    ) {
      return undefined;
    }
    const [argument] = call.arguments;
    const hasComment = editor.comments.some(
      ({ start, end }) =>
        (start >= call.start && end <= argument.start) ||
        (start >= argument.end && end <= call.end),
    );
    if (argument.type === 'SpreadElement' || hasComment) {
      return undefined;
    }
    calls.push({ call, argument });
  }
  return calls;
}

/** Replace a helper call with its argument and return whether the result names the type. */
function replaceHelperCall(
  editor: SourceEditor,
  { call, argument }: HelperCall,
  typeName: string,
): boolean {
  const parent = editor.parent(call);
  const addsType = !(
    argument.type === 'TSSatisfiesExpression' ||
    argument.type === 'TSAsExpression' ||
    (parent?.type === 'VariableDeclarator' && annotation(parent.id))
  );
  const wrapsArgument =
    argument.type === 'ArrowFunctionExpression' ||
    argument.type === 'ConditionalExpression' ||
    argument.type === 'LogicalExpression' ||
    argument.type === 'AssignmentExpression' ||
    argument.type === 'SequenceExpression';
  const wrapsResult =
    parent?.type === 'ArrowFunctionExpression' || parent?.type === 'MemberExpression';
  editor.edit(call.start, argument.start, `${wrapsResult ? '(' : ''}${wrapsArgument ? '(' : ''}`);
  editor.edit(
    argument.end,
    call.end,
    `${wrapsArgument ? ')' : ''}${addsType ? ` satisfies ${typeName}` : ''}${wrapsResult ? ')' : ''}`,
  );
  // An editor hint for JSON. The type has no such field.
  const schema =
    argument.type === 'ObjectExpression' ? objectProperty(argument, '$schema') : undefined;
  if (argument.type === 'ObjectExpression' && schema) {
    editor.remove(argument, schema);
  }
  return addsType;
}

/** The string literals of `oxlint.config.ts`. A JS plugin is an entry that names its package. */
export function collectOxlintModuleStrings(projectPath: string): Array<string> {
  const { oxlintModuleConfig } = detectConfigs(projectPath);
  if (!oxlintModuleConfig) {
    return [];
  }
  const file = path.join(projectPath, oxlintModuleConfig);
  const strings: Array<string> = [];
  try {
    new SourceEditor(file, fs.readFileSync(file, 'utf8')).visit({
      Literal: (node) => {
        if (isString(node)) {
          strings.push(node.value);
        }
      },
    });
  } catch {
    // Oxlint cannot load this file either.
  }
  return strings;
}

/** Whether `--full` can connect a root config, or has to ask for a manual merge. */
export function hasPendingOxcModuleConfig(projectPath: string, includeProblems = false): boolean {
  const configs = detectConfigs(projectPath);
  return OXC_TOOLS.some((tool) => {
    const plan = planOxcConfig(projectPath, configs, tool);
    return plan !== undefined && (includeProblems || !('problem' in plan));
  });
}

type OxcWorkspace = { rootDir: string; packages?: ReadonlyArray<{ path: string }> };

/**
 * Find the tools that a project still needs, because `vp lint` or `vp fmt` does not read the config
 * of the project. A package without a config uses the one of the nearest project above it.
 *
 * After the merge, leave out `merges`. Set `connected` to `false` before `connectOxcConfigs` runs.
 */
export function findKeptOxcTools(
  { rootDir, packages }: OxcWorkspace,
  { merges = 'none', connected = true }: { merges?: OxcMerges; connected?: boolean } = {},
): KeptOxcTools {
  const byProject = new Map<string, Set<string>>();
  const warnings: Array<string> = [];
  const projectPaths = getWorkspaceProjectPaths({ rootDir, packages });
  const projects = new Set(projectPaths);
  const inDirectory = (dir: string) =>
    byProject.get(findUp(dir, (parent) => projects.has(parent)) ?? rootDir);
  const declared = [...collectProjectDependencyNames(rootDir, packages).values()];
  const tools = OXC_TOOLS.filter(({ name }) => declared.some((names) => names.has(name)));
  if (tools.length === 0) {
    return { byProject, inDirectory, warnings };
  }
  const oxlintConfigs = prepareOxlintConfigs(projectPaths);
  for (const tool of tools) {
    const states = new Map(
      projectPaths.map((dir) => [
        dir,
        readOxcConfigState(dir, tool, { rootDir, packages }, oxlintConfigs, merges, connected),
      ]),
    );
    const unmerged = new Set<UnmergedOxcConfig>();
    const isConfigured = (dir: string) => (states.get(dir) ?? 'none') !== 'none';
    for (const dir of projectPaths) {
      const config = states.get(findUp(dir, isConfigured) ?? rootDir);
      // The scripts of a package that runs the tool at runtime keep it in any case.
      if (typeof config === 'object' && !packageDeclaresRuntimeDependency(dir, tool.name)) {
        byProject.set(dir, (byProject.get(dir) ?? new Set()).add(tool.name));
        unmerged.add(config);
      }
    }
    if (unmerged.size > 0) {
      const configs = [...unmerged];
      const files = configs.map(({ file }) => displayRelative(file, rootDir)).join(', ');
      const pronoun = configs.length > 1 ? 'them' : 'it';
      const advice = configs.every(({ needsFull }) => needsFull)
        ? 'Run `vp migrate --full` to merge it.'
        : `Move the settings to the \`${tool.configKey}\` block of the Vite config in the same directory, then run \`vp migrate\` again.`;
      warnings.push(
        `Kept ${tool.name} because \`vp ${tool.configKey}\` does not read ${files}. Scripts that use ${pronoun} still run ${tool.name}. ${advice}`,
      );
    }
  }
  return { byProject, inDirectory, warnings };
}

function findUp(dir: string, accepts: (dir: string) => boolean): string | undefined {
  for (let current = dir; ; current = path.dirname(current)) {
    if (accepts(current)) {
      return current;
    }
    if (current === path.dirname(current)) {
      return undefined;
    }
  }
}

interface UnmergedOxcConfig {
  file: string;
  /** Whether `vp migrate --full` would merge the config. */
  needsFull: boolean;
}

/** `none`: no config. `read`: the Vite config has the settings, or this run adds them. */
function readOxcConfigState(
  projectPath: string,
  tool: OxcTool,
  { rootDir, packages }: OxcWorkspace,
  oxlintConfigs: PreparedOxlintConfigs,
  merges: OxcMerges,
  connected: boolean,
): 'none' | 'read' | UnmergedOxcConfig {
  const isRoot = projectPath === rootDir;
  const isMerged = merges === 'all' || (merges === 'root' && isRoot);
  const configs = detectConfigs(projectPath);
  const plan = planOxcConfig(projectPath, configs, tool, rootDir);
  if (plan) {
    // A merged project still has a plan after `connectOxcConfigs` only if the connection failed.
    const canMerge = !('problem' in plan) && !(isMerged && connected);
    const file = path.join(projectPath, configs[tool.moduleConfig] ?? '');
    return canMerge && isMerged ? 'read' : { file, needsFull: canMerge && isRoot };
  }
  const viteConfigPath = configs.viteConfig && path.join(projectPath, configs.viteConfig);
  if (
    viteConfigPath &&
    hasConfigBlock(viteConfigPath, tool.configKey) &&
    // The first migration deletes a JSON config next to several blocks.
    !(merges === 'all' ? readInjectedDefaults : hasOnlyInjectedDefaults)(
      viteConfigPath,
      tool.configKey,
    )
  ) {
    return 'read';
  }
  const jsonConfig = configs[tool.jsonConfig];
  const filename = jsonConfig ?? configs[tool.moduleConfig];
  if (!filename) {
    return 'none';
  }
  const file = path.join(projectPath, filename);
  const isRetried =
    merges !== 'none' &&
    !!jsonConfig &&
    !!viteConfigPath &&
    !hasConfigBlock(viteConfigPath, tool.configKey) &&
    hasPendingOxlintMarker(viteConfigPath, jsonConfig);
  // Migration leaves the config of a tool that the package runs at runtime.
  const canMerge =
    !!jsonConfig &&
    !packageDeclaresRuntimeDependency(projectPath, tool.name) &&
    canMergeOxcConfig(projectPath, tool.configKey, jsonConfig, rootDir, oxlintConfigs) &&
    // `--full` leaves a config that a command names. The first migration and a retry merge it.
    (merges === 'all' ||
      isRetried ||
      !isRoot ||
      getExistingOxcConfigPreserveReason(projectPath, viteConfigPath, jsonConfig, tool.configKey, {
        packages,
      }) !== 'referenced');
  return canMerge && (isMerged || isRetried) ? 'read' : { file, needsFull: canMerge && isRoot };
}

/** Whether `vp fmt` would ignore the settings of a project that still formats with Oxfmt. */
export function keepsOxfmt(workspace: OxcWorkspace, kept = findKeptOxcTools(workspace)): boolean {
  return [...kept.byProject.values()].some((tools) => tools.has('oxfmt'));
}

/** Whether `vp check --fix` in the root, such as in the default commit hook, ignores settings. */
export function checkIgnoresSettings(
  workspace: OxcWorkspace,
  kept = findKeptOxcTools(workspace),
): boolean {
  return kept.byProject.has(workspace.rootDir) || keepsOxfmt(workspace, kept);
}

/** Directories with more than one config for a tool. Oxlint and Oxfmt reject them too. */
export function findOxcConfigConflicts(
  projectPaths: ReadonlyArray<string>,
): Array<{ projectPath: string; files: Array<string> }> {
  return projectPaths.flatMap((projectPath) => {
    const { viteConfig } = detectConfigs(projectPath);
    return OXC_TOOLS.flatMap((tool) => {
      const modules = tool.moduleFiles.filter(
        (name) => !viteConfig || !isConnected(path.join(projectPath, viteConfig), name),
      );
      const files = [...tool.jsonFiles, ...modules].filter((name) =>
        fs.existsSync(path.join(projectPath, name)),
      );
      return files.length > 1 && !packageDeclaresRuntimeDependency(projectPath, tool.name)
        ? [{ projectPath, files }]
        : [];
    });
  });
}

/** Replace a connected Oxc config that a `vp lint` or `vp fmt` command passes with `-c`. */
function replaceConfigArgs(command: string, cwd: string): string {
  let directory: string | undefined = cwd;
  let result = command;
  let offset = 0;
  for (const tokens of parseLiteralCommands(command, true) ?? []) {
    const values = tokens.map(({ value }) => value);
    if (values[0] === 'cd') {
      directory =
        directory !== undefined && values.length === 2
          ? path.resolve(directory, values[1])
          : undefined;
      continue;
    }
    const start = values.findIndex(
      (value, index) => value === 'vp' && ['lint', 'fmt', 'format'].includes(values[index + 1]),
    );
    if (start === -1 || directory === undefined) {
      continue;
    }
    // `vp` removes the first `--`, so the tool still reads the arguments after it.
    const args = start + (values[start + 2] === '--' ? 3 : 2);
    for (const { index, value } of findConfigArgs(values.slice(args))) {
      const token = tokens[args + index];
      const file = path.resolve(directory, value);
      const viteConfig = connectedViteConfig(file);
      const position = command.lastIndexOf(path.basename(file), token.end);
      if (viteConfig && position >= token.start) {
        const from = position + offset;
        result =
          result.slice(0, from) + viteConfig + result.slice(from + path.basename(file).length);
        offset += viteConfig.length - path.basename(file).length;
      }
    }
  }
  return result;
}

/** The name of the Vite config that imports this Oxc config. */
function connectedViteConfig(file: string): string | undefined {
  const filename = path.basename(file);
  if (!OXC_TOOLS.some(({ moduleFiles }) => moduleFiles.some((name) => name === filename))) {
    return undefined;
  }
  const { viteConfig } = detectConfigs(path.dirname(file));
  return viteConfig && isConnected(path.join(path.dirname(file), viteConfig), filename)
    ? viteConfig
    : undefined;
}

/**
 * Point `-c oxlint.config.ts` in `vp lint` and `vp fmt` commands at the Vite config that now
 * imports the file. The commands accept only a config with a `lint` or `fmt` field.
 */
function replaceOxcConfigArgs(commands: JsonObject, cwd: string): JsonObject {
  const replace = (value: JsonValue): JsonValue =>
    typeof value === 'string' ? replaceConfigArgs(value, cwd) : value;
  return Object.fromEntries(
    Object.entries(commands).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.map(replace) : value && replace(value),
    ]),
  );
}

const UNSUPPORTED_CONFIG_ARG_RE =
  /\bvp (?:lint|fmt|format)\b[^&|;\n]*\s(?:-c|(?:-c[\s=]?|--config[\s=])\S*\b)(ox(?:lint|fmt)\.config\.m?ts)\b/;

function warnConfigArg(source: string, location: string, report?: MigrationReport): void {
  const filename = UNSUPPORTED_CONFIG_ARG_RE.exec(source)?.[1];
  if (filename) {
    warnMigration(
      `${location} passes ${filename} with -c. \`vp lint\` and \`vp fmt\` accept only a Vite config there.`,
      report,
    );
  }
}

/**
 * Apply {@link replaceOxcConfigArgs} to the manifest and the Vite config of each project, and
 * return whether a file changed.
 */
export function rewriteOxcConfigArgs(
  projectPaths: ReadonlyArray<string>,
  report?: MigrationReport,
): boolean {
  let changed = false;
  for (const projectPath of projectPaths) {
    const packageJsonPath = path.join(projectPath, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      editJsonFile(packageJsonPath, (pkg) => {
        let updated = false;
        for (const field of ['scripts', 'lint-staged']) {
          const commands = pkg[field];
          if (!isJsonObject(commands)) {
            continue;
          }
          const replaced = replaceOxcConfigArgs(commands, projectPath);
          if (!isDeepStrictEqual(replaced, commands)) {
            pkg[field] = replaced;
            updated = true;
          }
          for (const [name, value] of Object.entries(replaced)) {
            const location = `The ${name} command in ${displayRelative(packageJsonPath)}`;
            for (const command of [value].flat()) {
              if (typeof command === 'string') {
                warnConfigArg(command, location, report);
              }
            }
          }
        }
        changed ||= updated;
        return updated ? pkg : undefined;
      });
    }
    changed = rewriteViteConfigArgs(projectPath, report) || changed;
  }
  return changed;
}

/** Update the commands of `staged` and `run.tasks`. Returns whether the file changed. */
export function rewriteViteConfigArgs(projectPath: string, report?: MigrationReport): boolean {
  const { viteConfig } = detectConfigs(projectPath);
  if (!viteConfig) {
    return false;
  }
  const file = path.join(projectPath, viteConfig);
  const original = fs.readFileSync(file, 'utf8');
  if (!UNSUPPORTED_CONFIG_ARG_RE.test(original)) {
    return false;
  }
  let source = original;
  try {
    const editor = new SourceEditor(file, source);
    editor.visit({
      Literal: (node) => {
        if (isString(node)) {
          const replaced = replaceConfigArgs(node.value, projectPath);
          if (replaced !== node.value) {
            editor.replace(node, JSON.stringify(replaced));
          }
        }
      },
    });
    source = editor.finish().content;
    fs.writeFileSync(file, source);
  } catch {
    // The warning below names the file.
  }
  warnConfigArg(source, `A command in ${displayRelative(file)}`, report);
  return source !== original;
}
