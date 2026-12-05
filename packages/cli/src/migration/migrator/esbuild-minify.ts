import fs from 'node:fs';
import path from 'node:path';

import type {
  Node,
  ObjectExpression,
  ObjectMethodProperty,
  ObjectProperty,
} from '@oxc-project/types';
import {
  isCancel,
  log as promptLog,
  select as promptSelect,
} from '@voidzero-dev/vite-plus-prompts';

import { editJsonFile } from '../../utils/json.ts';
import { displayRelative } from '../../utils/path.ts';
import { cancelAndExit } from '../../utils/prompts.ts';
import { muted } from '../../utils/terminal.ts';
import { isString, propertyName } from '../ast-utils.ts';
import type { EsbuildMinifierOption } from '../compat/esbuild-minify.ts';
import { builtInMinifiers, ESBUILD_MINIFIER_OPTIONS } from '../compat/esbuild-minify.ts';
import { detectConfigs } from '../detector.ts';
import type { MigrationReport } from '../report.ts';
import { isModuleExports, SourceEditor } from '../vitest-v5/ast.ts';
import { resolveConfigExpression } from '../vitest-v5/config-object.ts';
import { readPackageJsonIfExists, warnMigration } from './shared.ts';

/** The range that "Keep esbuild" adds. It must satisfy the optional `esbuild`
 * peer range of `@voidzero-dev/vite-plus-core`. */
export const ESBUILD_DEPENDENCY_RANGE = '^0.28.0';

const MIGRATION_GUIDE_URL: Record<EsbuildMinifierOption, string> = {
  minify: 'https://vite.dev/guide/migration#javascript-minification-by-oxc',
  cssMinify: 'https://vite.dev/guide/migration#css-minification-by-lightning-css',
};

// `esbuild` options that change esbuild minification output. Oxc ignores them.
const ESBUILD_MINIFY_SETTINGS = new Set([
  'charset',
  'drop',
  'dropLabels',
  'ignoreAnnotations',
  'keepNames',
  'legalComments',
  'lineLimit',
  'mangleCache',
  'mangleProps',
  'mangleQuoted',
  'minifyIdentifiers',
  'minifySyntax',
  'minifyWhitespace',
  'pure',
  'reserveProps',
]);

interface EsbuildMinifierScan {
  editor: SourceEditor;
  /** `'esbuild'` literals that the migration can replace. */
  literals: Array<{ option: EsbuildMinifierOption; path: string; value: Node }>;
  /** Computed values that contain `'esbuild'`, such as a mode ternary. */
  dynamic: Array<EsbuildMinifierOption>;
  /** esbuild minify settings in the `esbuild` option. */
  esbuildSettings: Array<string>;
  /** The `esbuild` option is not a plain object, so its settings are unknown. */
  unknownEsbuildSettings: boolean;
}

export interface EsbuildMinifierProject {
  configPath: string;
  /** Options that select esbuild with a literal that the migration replaces. */
  options: Set<EsbuildMinifierOption>;
  /** Config paths of those literals, such as `build.minify`. */
  paths: Array<string>;
  esbuildSettings: Array<string>;
}

export interface EsbuildMinifierPlan {
  projects: Map<string, EsbuildMinifierProject>;
  /** The user chose to keep esbuild. The migration then adds the package. */
  keepEsbuild: boolean;
}

type Property = ObjectProperty | ObjectMethodProperty;

function isAstNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'type' in value && 'start' in value;
}

function unwrapExpression(node: Node): Node {
  let current = node;
  while (
    current.type === 'TSAsExpression' ||
    current.type === 'TSSatisfiesExpression' ||
    current.type === 'TSNonNullExpression' ||
    current.type === 'TSTypeAssertion' ||
    current.type === 'ParenthesizedExpression'
  ) {
    current = current.expression;
  }
  return current;
}

// The property that sets `key`, unless a later spread or computed key can set
// it again. A spread before the property cannot override it.
function finalProperty(object: ObjectExpression, key: string): Property | undefined {
  let found: Property | undefined;
  for (const property of object.properties) {
    if (property.type === 'SpreadElement' || property.computed) {
      found = undefined;
    } else if (propertyName(property.key) === key) {
      found = property.kind === 'init' && !property.method ? property : undefined;
    }
  }
  return found;
}

function objectValue(property: Property | undefined): ObjectExpression | undefined {
  const value = property && unwrapExpression(property.value);
  return value?.type === 'ObjectExpression' ? value : undefined;
}

function mentionsEsbuild(node: Node): boolean {
  if (isString(node)) {
    return node.value === 'esbuild';
  }
  if (node.type === 'TemplateElement') {
    return node.value.cooked === 'esbuild';
  }
  return Object.values(node).some((value: unknown) =>
    (Array.isArray(value) ? value : [value]).some(
      (child: unknown) => isAstNode(child) && mentionsEsbuild(child),
    ),
  );
}

function scanBuild(scan: EsbuildMinifierScan, build: ObjectExpression | undefined, at: string) {
  if (!build) {
    return;
  }
  for (const option of ESBUILD_MINIFIER_OPTIONS) {
    const property = finalProperty(build, option);
    if (!property) {
      continue;
    }
    const value = unwrapExpression(property.value);
    if (isString(value)) {
      if (value.value === 'esbuild') {
        scan.literals.push({ option, path: `${at}.${option}`, value: property.value });
      }
    } else if (mentionsEsbuild(value)) {
      scan.dynamic.push(option);
    }
  }
}

function scanEsbuildSettings(scan: EsbuildMinifierScan, property: Property | undefined) {
  const value = property && unwrapExpression(property.value);
  if (!value || (value.type === 'Literal' && value.value === false)) {
    return;
  }
  if (value.type !== 'ObjectExpression') {
    scan.unknownEsbuildSettings = true;
    return;
  }
  for (const setting of value.properties) {
    const name = setting.type === 'Property' ? propertyName(setting.key) : undefined;
    if (setting.type === 'SpreadElement' || setting.computed || name === undefined) {
      scan.unknownEsbuildSettings = true;
    } else if (ESBUILD_MINIFY_SETTINGS.has(name) && !scan.esbuildSettings.includes(name)) {
      scan.esbuildSettings.push(name);
    }
  }
}

// The config objects that the file exports, read without running config code.
function exportedConfigObjects(editor: SourceEditor): Array<ObjectExpression> {
  const objects: Array<ObjectExpression> = [];
  for (const statement of editor.ast.body) {
    let exported: Node | undefined;
    if (statement.type === 'ExportDefaultDeclaration') {
      exported = statement.declaration;
    } else if (
      statement.type === 'ExpressionStatement' &&
      statement.expression.type === 'AssignmentExpression' &&
      isModuleExports(editor, statement.expression.left)
    ) {
      exported = statement.expression.right;
    }
    const object = exported && resolveConfigExpression(editor, unwrapExpression(exported));
    if (object) {
      objects.push(object);
    }
  }
  return objects;
}

function scanEsbuildMinifiers(file: string, source: string): EsbuildMinifierScan | undefined {
  let editor: SourceEditor;
  try {
    editor = new SourceEditor(file, source);
  } catch {
    return undefined;
  }
  const scan: EsbuildMinifierScan = {
    editor,
    literals: [],
    dynamic: [],
    esbuildSettings: [],
    unknownEsbuildSettings: false,
  };
  for (const config of exportedConfigObjects(editor)) {
    scanBuild(scan, objectValue(finalProperty(config, 'build')), 'build');
    const environments = objectValue(finalProperty(config, 'environments'));
    for (const property of environments?.properties ?? []) {
      if (property.type !== 'Property') {
        continue;
      }
      const name = propertyName(property.key);
      const environment = objectValue(property);
      if (
        environments &&
        environment &&
        name !== undefined &&
        finalProperty(environments, name) === property
      ) {
        scanBuild(
          scan,
          objectValue(finalProperty(environment, 'build')),
          `environments.${name}.build`,
        );
      }
    }
    scanEsbuildSettings(scan, finalProperty(config, 'esbuild'));
  }
  return scan;
}

function declaresEsbuild(projectPath: string, rootDir: string): boolean {
  return [projectPath, rootDir].some((dir) => {
    const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
    return [pkg?.dependencies, pkg?.devDependencies, pkg?.optionalDependencies].some(
      (dependencies) => dependencies?.esbuild !== undefined,
    );
  });
}

function viteConfigPath(projectPath: string): string | undefined {
  const viteConfig = detectConfigs(projectPath).viteConfig;
  return viteConfig ? path.join(projectPath, viteConfig) : undefined;
}

// A project that declares esbuild already builds with it, so it needs no change.
function readProject(projectPath: string, rootDir: string) {
  const configPath = viteConfigPath(projectPath);
  if (!configPath || declaresEsbuild(projectPath, rootDir)) {
    return undefined;
  }
  const source = fs.readFileSync(configPath, 'utf8');
  const scan = scanEsbuildMinifiers(configPath, source);
  return scan && { ...scan, configPath, source };
}

function esbuildMinifierWarning(configLabel: string, option: EsbuildMinifierOption): string {
  return (
    `${configLabel}: esbuild minification (\`build.${option}: 'esbuild'\`) needs the \`esbuild\` package, which Vite 8 no longer installs. ` +
    `Add \`esbuild\` to devDependencies, or set \`build.${option}\` to \`true\` to use ${builtInMinifiers([option])}. ` +
    `See ${MIGRATION_GUIDE_URL[option]}`
  );
}

function esbuildSettingsWarning(configLabel: string, settings: ReadonlyArray<string>): string {
  const found =
    settings.length > 0
      ? settings.map((setting) => `\`esbuild.${setting}\``).join(', ')
      : 'the settings in the `esbuild` option';
  return (
    `${configLabel}: Oxc does not apply the esbuild minify settings (${found}). ` +
    `Port them to \`build.rolldownOptions.output.minify\` where Oxc supports them, or set \`build.minify: 'esbuild'\` again and add \`esbuild\` to devDependencies. ` +
    `See ${MIGRATION_GUIDE_URL.minify}`
  );
}

/** Find Vite configs that select esbuild with a literal that the migration can replace. */
export function detectEsbuildMinifiers(
  projectPaths: ReadonlyArray<string>,
  rootDir: string,
): Map<string, EsbuildMinifierProject> {
  const projects = new Map<string, EsbuildMinifierProject>();
  for (const projectPath of projectPaths) {
    const project = readProject(projectPath, rootDir);
    if (!project || project.literals.length === 0) {
      continue;
    }
    projects.set(projectPath, {
      configPath: project.configPath,
      options: new Set(project.literals.map((literal) => literal.option)),
      paths: project.literals.map((literal) => literal.path),
      esbuildSettings: project.esbuildSettings,
    });
  }
  return projects;
}

/**
 * Ask whether to keep esbuild minification. The default switches to the
 * built-in minifiers, and non-interactive runs always switch. Return whether
 * the user chose to keep esbuild.
 */
export async function confirmEsbuildMinifierMigration(
  projects: ReadonlyMap<string, EsbuildMinifierProject>,
  rootDir: string,
  interactive: boolean,
): Promise<boolean> {
  if (projects.size === 0) {
    return false;
  }
  const options = ESBUILD_MINIFIER_OPTIONS.filter((option) =>
    [...projects.values()].some((project) => project.options.has(option)),
  );
  const target = builtInMinifiers(options);
  if (!interactive) {
    promptLog.info(`esbuild minification detected. Switching to ${target}...`);
    return false;
  }
  const locations = Array.from(
    projects.values(),
    (project) =>
      `${displayRelative(project.configPath, rootDir)} sets ${project.paths.join(' and ')} to 'esbuild'.`,
  );
  const settings = [
    ...new Set([...projects.values()].flatMap((project) => project.esbuildSettings)),
  ];
  const settingsNote =
    options.includes('minify') && settings.length > 0
      ? `\n  ${muted(`Oxc does not apply ${settings.map((setting) => `esbuild.${setting}`).join(', ')}.`)}`
      : '';
  const choice = await promptSelect({
    message:
      `Switch esbuild minification to ${target}?\n  ` +
      muted(`Vite 8 no longer installs esbuild. ${locations.join(' ')}`) +
      settingsNote,
    options: [
      { label: `Switch to ${target}`, value: 'switch' as const, hint: 'recommended' },
      { label: 'Keep esbuild', value: 'keep' as const, hint: 'add esbuild to devDependencies' },
    ],
    initialValue: 'switch' as const,
    testId: 'esbuild-minify',
  });
  if (isCancel(choice)) {
    cancelAndExit();
  }
  return choice === 'keep';
}

function addEsbuildDevDependency(projectPath: string): boolean {
  let added = false;
  editJsonFile<{ devDependencies?: Record<string, string> }>(
    path.join(projectPath, 'package.json'),
    (pkg) => {
      const devDependencies = pkg.devDependencies ?? {};
      if (devDependencies.esbuild !== undefined) {
        return undefined;
      }
      const names = Object.keys(devDependencies);
      const sorted = names.every((name, index) => index === 0 || names[index - 1] <= name);
      const entries: Array<[string, string]> = [
        ...Object.entries(devDependencies),
        ['esbuild', ESBUILD_DEPENDENCY_RANGE],
      ];
      pkg.devDependencies = Object.fromEntries(
        sorted ? entries.toSorted(([left], [right]) => (left < right ? -1 : 1)) : entries,
      );
      added = true;
      return pkg;
    },
  );
  return added;
}

/**
 * Apply the esbuild minifier decision to a project's Vite config. Replace each
 * `'esbuild'` literal with `true`, or add `esbuild` to devDependencies when the
 * user keeps it. Warn about computed values that can select esbuild.
 */
export function migrateEsbuildMinifiers(
  projectPath: string,
  rootDir: string,
  keepEsbuild: boolean,
  report?: MigrationReport,
): void {
  const project = readProject(projectPath, rootDir);
  if (!project) {
    return;
  }
  const configLabel = displayRelative(project.configPath, rootDir);
  if (keepEsbuild && project.literals.length > 0) {
    if (addEsbuildDevDependency(projectPath) && report) {
      report.addedEsbuildDependency = true;
    }
    return;
  }
  for (const option of new Set(project.dynamic)) {
    warnMigration(esbuildMinifierWarning(configLabel, option), report);
  }
  if (project.literals.length === 0) {
    return;
  }
  for (const literal of project.literals) {
    project.editor.replace(literal.value, 'true');
  }
  const { content } = project.editor.finish();
  if (content === project.source) {
    for (const literal of project.literals) {
      warnMigration(esbuildMinifierWarning(configLabel, literal.option), report);
    }
    return;
  }
  fs.writeFileSync(project.configPath, content);
  const switched = new Set(project.literals.map((literal) => literal.option));
  if (report) {
    report.switchedEsbuildMinifierConfigCount += 1;
    report.switchedEsbuildMinifiers = ESBUILD_MINIFIER_OPTIONS.filter(
      (option) => switched.has(option) || report.switchedEsbuildMinifiers.includes(option),
    );
  }
  if (
    switched.has('minify') &&
    (project.esbuildSettings.length > 0 || project.unknownEsbuildSettings)
  ) {
    warnMigration(esbuildSettingsWarning(configLabel, project.esbuildSettings), report);
  }
}

/**
 * Warn about minifier options that select esbuild in the resolved config and
 * that the migration does not handle, such as values built by a helper.
 */
export function warnUnhandledEsbuildMinifiers(
  projectPath: string,
  rootDir: string,
  resolved: ReadonlyArray<EsbuildMinifierOption>,
  plan: EsbuildMinifierPlan | undefined,
  report: MigrationReport,
): void {
  if (resolved.length === 0 || declaresEsbuild(projectPath, rootDir)) {
    return;
  }
  const project = plan?.projects.get(projectPath);
  if (project && plan?.keepEsbuild) {
    return;
  }
  const configPath = viteConfigPath(projectPath);
  const configLabel = configPath
    ? displayRelative(configPath, rootDir)
    : displayRelative(projectPath, rootDir) || '.';
  for (const option of resolved) {
    if (!project?.options.has(option)) {
      warnMigration(esbuildMinifierWarning(configLabel, option), report);
    }
  }
}
