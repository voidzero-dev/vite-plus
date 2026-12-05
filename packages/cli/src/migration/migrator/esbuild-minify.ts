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
import type {
  EsbuildMinifierOption,
  EsbuildMinifierState,
  EsbuildMinifierUse,
  ResolvedEsbuildMinify,
} from '../compat/esbuild-minify.ts';
import {
  builtInMinifiers,
  ESBUILD_MINIFIER_OPTIONS,
  ESBUILD_MINIFY_SETTINGS,
  esbuildMinifierPaths,
  isEsbuildMinifySetting,
} from '../compat/esbuild-minify.ts';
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

interface EsbuildMinifierScan {
  editor: SourceEditor;
  /** `'esbuild'` literals that the migration can replace. */
  literals: Array<EsbuildMinifierUse & { value: Node }>;
  /** Computed values that contain `'esbuild'`, such as a mode ternary. */
  dynamic: Array<EsbuildMinifierUse>;
  /** esbuild minify settings in the `esbuild` option. */
  esbuildSettings: Array<string>;
  /** A spread, a variable, or a computed key can set the `esbuild` option or
   * its settings, so the scan cannot read all of them. */
  unknownEsbuildSettings: boolean;
}

export interface EsbuildMinifierProject {
  configPath: string;
  /** Options that select esbuild with a literal that the migration replaces. */
  options: Set<EsbuildMinifierOption>;
  /** Config paths of those literals, such as `build.minify`. */
  paths: Array<string>;
  esbuildSettings: Array<string>;
  unknownEsbuildSettings: boolean;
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

/** What the migration applied to a project before the config worker resolves it. */
export interface EsbuildMinifierMigration {
  /** The `'esbuild'` literals that the migration replaced. */
  switched: Array<EsbuildMinifierUse>;
  dynamic: Array<EsbuildMinifierUse>;
  esbuildSettings: Array<string>;
  unknownEsbuildSettings: boolean;
}

interface PropertyLookup {
  property?: Property;
  /** A spread, a computed key, or a getter can set the key. */
  unknown: boolean;
}

// The property that sets `key` last. A spread or a computed key after it, or a
// getter, can set `key` instead, so the value is unknown. A spread before the
// property cannot override it.
function lookupProperty(object: ObjectExpression, key: string): PropertyLookup {
  let result: PropertyLookup = { unknown: false };
  for (const property of object.properties) {
    if (property.type === 'SpreadElement' || property.computed) {
      result = { unknown: true };
    } else if (propertyName(property.key) === key) {
      result =
        property.kind === 'init' && !property.method
          ? { property, unknown: false }
          : { unknown: true };
    }
  }
  return result;
}

function finalProperty(object: ObjectExpression, key: string): Property | undefined {
  return lookupProperty(object, key).property;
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
    const path = `${at}.${option}`;
    if (isString(value)) {
      if (value.value === 'esbuild') {
        scan.literals.push({ option, path, value: property.value });
      }
    } else if (mentionsEsbuild(value)) {
      scan.dynamic.push({ option, path });
    }
  }
}

function scanEsbuildSettings(scan: EsbuildMinifierScan, { property, unknown }: PropertyLookup) {
  if (unknown) {
    scan.unknownEsbuildSettings = true;
    return;
  }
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
    } else if (isEsbuildMinifySetting(name) && !scan.esbuildSettings.includes(name)) {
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
    scanEsbuildSettings(scan, lookupProperty(config, 'esbuild'));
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

// Each environment inherits a top-level minifier unless it sets its own, so a
// top-level path can stand for environment builds too.
function esbuildMinifierWarning(configLabel: string, { option, path }: EsbuildMinifierUse): string {
  const environments = path.startsWith('build.')
    ? ` An environment that sets its own \`build.${option}\` needs the same change.`
    : '';
  return (
    `${configLabel}: esbuild minification (\`${path}: 'esbuild'\`) needs the \`esbuild\` package, which Vite 8 no longer installs. ` +
    `Add \`esbuild\` to devDependencies, or set \`${path}\` to \`true\` to use ${builtInMinifiers([option])}.${environments} ` +
    `See ${MIGRATION_GUIDE_URL[option]}`
  );
}

// The settings that the built-in minifier for `option` does not apply.
function ignoredSettings(option: EsbuildMinifierOption, settings: Iterable<string>): Array<string> {
  return [...settings].filter((setting) => ESBUILD_MINIFY_SETTINGS[option].has(setting));
}

// The options that replace an esbuild setting. Oxc lowers syntax for
// `build.target`. Rolldown adds `postBanner` and `postFooter` after it
// minifies a chunk, as esbuild adds `banner` and `footer`. The top-level
// `define` option applies to every module.
const OXC_REPLACEMENTS = new Map([
  ['supported', '`build.target`'],
  ['banner', '`build.rolldownOptions.output.postBanner`'],
  ['footer', '`build.rolldownOptions.output.postFooter`'],
  ['define', 'the top-level `define` option'],
]);

// The fix for each ignored setting. `paths` are the switched options.
function settingsAdvice(
  option: EsbuildMinifierOption,
  settings: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
  declared: boolean,
): string {
  const restore = paths.map((path) => `\`${path}: 'esbuild'\``).join(' and ');
  const keep = `set ${restore} again${declared ? '' : ' and add `esbuild` to devDependencies'}.`;
  if (option === 'cssMinify') {
    return `Check the CSS output, or ${keep}`;
  }
  const port = '`build.rolldownOptions.output.minify` where Oxc supports them';
  const replaced = settings.flatMap((setting) => {
    const replacement = OXC_REPLACEMENTS.get(setting);
    return replacement ? [`${replacement} in place of \`esbuild.${setting}\``] : [];
  });
  if (replaced.length === 0) {
    return `Port them to ${port}, or ${keep}`;
  }
  const set = `Set ${replaced.join(' and ')}`;
  return replaced.length === settings.length
    ? `${set}, or ${keep}`
    : `${set}, and port the other settings to ${port}. To keep esbuild, ${keep}`;
}

function esbuildSettingsWarning(
  configLabel: string,
  option: EsbuildMinifierOption,
  settings: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
  declared: boolean,
): string {
  const subject =
    settings.length > 0
      ? `the esbuild minify settings (${settings.map((setting) => `\`esbuild.${setting}\``).join(', ')})`
      : 'esbuild minify settings that a spread or variable in this config can set';
  return `${configLabel}: ${builtInMinifiers([option])} does not apply ${subject}. ${settingsAdvice(option, settings, paths, declared)} See ${MIGRATION_GUIDE_URL[option]}`;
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
      unknownEsbuildSettings: project.unknownEsbuildSettings,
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
  const settingsNote = options
    .flatMap((option) => {
      const optionProjects = [...projects.values()].filter((project) =>
        project.options.has(option),
      );
      const settings = ignoredSettings(
        option,
        new Set(optionProjects.flatMap((project) => project.esbuildSettings)),
      );
      const minifier = builtInMinifiers([option]);
      if (settings.length > 0) {
        return [
          `${minifier} does not apply ${settings.map((setting) => `esbuild.${setting}`).join(', ')}.`,
        ];
      }
      return optionProjects.some((project) => project.unknownEsbuildSettings)
        ? [
            `${minifier} does not apply esbuild minify settings that a spread or variable in the config can set.`,
          ]
        : [];
    })
    .map((note) => `\n  ${muted(note)}`)
    .join('');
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
 * user keeps it. Run it for every project before the config worker resolves
 * any project, so the worker reports only the esbuild minifiers that remain.
 */
export function migrateEsbuildMinifiers(
  projectPath: string,
  rootDir: string,
  keepEsbuild: boolean,
  report?: MigrationReport,
): EsbuildMinifierMigration | undefined {
  const project = readProject(projectPath, rootDir);
  if (!project) {
    return undefined;
  }
  const migration: EsbuildMinifierMigration = {
    switched: [],
    dynamic: project.dynamic,
    esbuildSettings: project.esbuildSettings,
    unknownEsbuildSettings: project.unknownEsbuildSettings,
  };
  if (project.literals.length === 0) {
    return migration;
  }
  if (keepEsbuild) {
    if (addEsbuildDevDependency(projectPath) && report) {
      report.addedEsbuildDependency = true;
    }
    return migration;
  }
  for (const literal of project.literals) {
    project.editor.replace(literal.value, 'true');
  }
  const { content } = project.editor.finish();
  if (content === project.source) {
    const configLabel = displayRelative(project.configPath, rootDir);
    for (const literal of project.literals) {
      warnMigration(esbuildMinifierWarning(configLabel, literal), report);
    }
    return migration;
  }
  fs.writeFileSync(project.configPath, content);
  migration.switched = project.literals.map(({ option, path }) => ({ option, path }));
  if (report) {
    report.switchedEsbuildMinifierConfigCount += 1;
    report.switchedEsbuildMinifiers = ESBUILD_MINIFIER_OPTIONS.filter(
      (option) =>
        migration.switched.some((literal) => literal.option === option) ||
        report.switchedEsbuildMinifiers.includes(option),
    );
  }
  return migration;
}

// The keys of the builds that use esbuild for a minifier state.
function esbuildBuilds(state: EsbuildMinifierState | undefined): Array<string> {
  if (!state) {
    return [];
  }
  return state.environments.length > 0
    ? state.environments.map((name) => `environments.${name}`)
    : ['build'];
}

/**
 * The paths to set again to restore esbuild for `option`, or none when the
 * switch did not change the minifier of any build in the project. With both
 * resolutions, compare each environment: a build that used esbuild before the
 * switch and not after it changed, also through an imported config. The paths
 * are the literals that the migration edited in this project, or else the
 * resolved paths that changed.
 */
function switchedPaths(
  option: EsbuildMinifierOption,
  migration: EsbuildMinifierMigration | undefined,
  before: ResolvedEsbuildMinify | undefined,
  after: ResolvedEsbuildMinify | undefined,
): Array<string> {
  const literals = (migration?.switched ?? [])
    .filter((literal) => literal.option === option)
    .map(({ path }) => path);
  if (!before || !after) {
    return literals;
  }
  const was = before.minifiers.find((state) => state.option === option);
  const now = after.minifiers.find((state) => state.option === option);
  const remaining = new Set(esbuildBuilds(now));
  if (esbuildBuilds(was).every((build) => remaining.has(build))) {
    return [];
  }
  if (literals.length > 0) {
    return literals;
  }
  if (was?.topLevel && !now?.topLevel) {
    return [`build.${option}`];
  }
  return (was?.environments ?? [])
    .filter((name) => !now?.environments.includes(name))
    .map((name) => `environments.${name}.build.${option}`);
}

/**
 * Warn about esbuild minification after the config worker resolved the
 * project. `resolved` is the config after the switch, and `before` is the
 * config before it. Each is undefined when the worker failed or did not run;
 * the warnings then use what the static scan found. A project that declares
 * esbuild needs no warning about the package, but an imported config can
 * still switch its minifier.
 */
export function reportEsbuildMinifiers(
  projectPath: string,
  rootDir: string,
  migration: EsbuildMinifierMigration | undefined,
  resolved: ResolvedEsbuildMinify | undefined,
  report: MigrationReport,
  before?: ResolvedEsbuildMinify,
): void {
  const declared = declaresEsbuild(projectPath, rootDir);
  const configPath = viteConfigPath(projectPath);
  const configLabel = configPath
    ? displayRelative(configPath, rootDir)
    : displayRelative(projectPath, rootDir) || '.';
  if (!declared) {
    const remaining = new Map(
      (resolved
        ? resolved.minifiers.flatMap(esbuildMinifierPaths)
        : (migration?.dynamic ?? [])
      ).map((minifier) => [minifier.path, minifier]),
    );
    for (const minifier of remaining.values()) {
      warnMigration(esbuildMinifierWarning(configLabel, minifier), report);
    }
  }
  // A plugin can supply settings only while esbuild minifies, so the settings
  // before the switch count too.
  const settings = new Set([
    ...(migration?.esbuildSettings ?? []),
    ...(before?.settings ?? []),
    ...(resolved?.settings ?? []),
  ]);
  const unknown = !resolved && !!migration?.unknownEsbuildSettings;
  for (const option of ESBUILD_MINIFIER_OPTIONS) {
    const paths = switchedPaths(option, migration, before, resolved);
    const ignored = ignoredSettings(option, settings);
    if (paths.length > 0 && (ignored.length > 0 || unknown)) {
      warnMigration(esbuildSettingsWarning(configLabel, option, ignored, paths, declared), report);
    }
  }
}

/**
 * Resolve the projects before a switch. A project can import a config that
 * the switch edits, so only a comparison with the config after the switch
 * shows which minifiers changed in that project. A project without a Vite
 * config cannot import one, so the probe skips it.
 */
export async function resolveBeforeEsbuildSwitch(
  projectPaths: ReadonlyArray<string>,
  plan: EsbuildMinifierPlan | undefined,
  resolve: (projectPath: string, index: number) => Promise<ResolvedEsbuildMinify | undefined>,
): Promise<Map<string, ResolvedEsbuildMinify | undefined>> {
  const before = new Map<string, ResolvedEsbuildMinify | undefined>();
  if (!plan || plan.keepEsbuild || plan.projects.size === 0) {
    return before;
  }
  for (const [index, projectPath] of projectPaths.entries()) {
    if (viteConfigPath(projectPath)) {
      before.set(projectPath, await resolve(projectPath, index));
    }
  }
  return before;
}
