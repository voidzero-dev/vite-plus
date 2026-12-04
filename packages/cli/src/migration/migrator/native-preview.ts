import fs from 'node:fs';
import path from 'node:path';

import { getMajor, isRangeSubset, normalizeRange, satisfies } from 'verkit';

import {
  classifyNativePreviewPackConfig,
  rewriteNativePreviewPackConfigToTsc,
} from '../../../binding/index.js';
import type { WorkspaceInfoOptional } from '../../types/index.ts';
import { PackageManager } from '../../types/index.ts';
import type { CatalogDependencyResolver } from '../../utils/catalog.ts';
import {
  NATIVE_DTS_TYPESCRIPT_VERSION as TYPESCRIPT,
  VITE_PLUS_CORE_NAME,
} from '../../utils/constants.ts';
import type { JsonObject, JsonValue } from '../../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../../utils/json-value.ts';
import { readJsonFile, writeJsonFile } from '../../utils/json.ts';
import { detectPackageMetadata } from '../../utils/package.ts';
import { displayRelative } from '../../utils/path.ts';
import { findNearestTsconfig, readTsconfigBooleanOption } from '../../utils/tsconfig.ts';
import { findViteConfigUp } from '../../utils/vite-config-lookup.ts';
import { detectConfigs } from '../detector.ts';
import type { MigrationReport } from '../report.ts';
import { createCatalogDependencyResolver } from './catalog.ts';
import type { DependencyBag } from './shared.ts';
import { declaresRuntimeDependency, readPackageJsonIfExists, REMOVE_PACKAGES } from './shared.ts';
import { getWorkspaceProjectPaths, sourceTreeMatches } from './source-scan.ts';

const PREVIEW = '@typescript/native-preview';
const INSTALL_FIELDS = ['devDependencies', 'dependencies', 'optionalDependencies'] as const;
type Project = { dir: string; file: string; pkg: DependencyBag };

// A pnpm workspace can list the root itself as a member (`packages: ['.']`).
function readProjects(
  workspace: Pick<WorkspaceInfoOptional, 'rootDir' | 'packages'>,
): Array<Project> {
  return [...new Set(getWorkspaceProjectPaths(workspace))].flatMap((dir) => {
    const file = path.join(dir, 'package.json');
    const pkg = readPackageJsonIfExists(file);
    return pkg ? [{ dir, file, pkg }] : [];
  });
}

function reportTypeScriptUpgrade(
  report: MigrationReport,
  dir: string,
  rootDir: string,
  from: string | undefined,
): void {
  report.dependencyUpgrades.push({
    name: dir === rootDir ? 'typescript' : `typescript (${displayRelative(dir, rootDir)})`,
    from,
    to: TYPESCRIPT,
  });
}

function installField(
  pkg: DependencyBag,
  name: string,
): (typeof INSTALL_FIELDS)[number] | undefined {
  return INSTALL_FIELDS.find((field) => pkg[field]?.[name] !== undefined);
}

function declaresPreview({ pkg }: Project): boolean {
  return !!installField(pkg, PREVIEW) || !!pkg.peerDependencies?.[PREVIEW];
}

function typeScriptSpec({ pkg }: Project): string | undefined {
  const field = installField(pkg, 'typescript');
  return field && pkg[field]?.typescript;
}

type PackGenerator = {
  file: string;
  kind: 'tsgo' | 'manual' | 'classic';
  source: string;
  standalone: boolean;
  tsdownConfig: string | undefined;
};

// `vp pack` loads the package's Vite config, or else the nearest one in a parent
// directory up to the workspace root. Migration moves a package's standalone
// tsdown config into its own Vite config.
function packGenerator(dir: string, rootDir: string): PackGenerator | undefined {
  let configDir = dir;
  let configs = detectConfigs(dir);
  if (!configs.viteConfig && !configs.tsdownConfig && dir !== rootDir) {
    const inherited = findViteConfigUp(path.dirname(dir), rootDir);
    if (!inherited) {
      return undefined;
    }
    configDir = path.dirname(inherited);
    configs = detectConfigs(configDir);
  }
  const { viteConfig, tsdownConfig } = configs;
  for (const [file, standalone] of [
    [viteConfig, false],
    [tsdownConfig, true],
  ] as const) {
    if (!file) {
      continue;
    }
    const source = fs.readFileSync(path.join(configDir, file), 'utf8');
    const config = file.endsWith('.json') ? `export default ${source}` : source;
    const kind = classifyNativePreviewPackConfig(config, standalone, tsdownConfig);
    if (kind === 'none') {
      return undefined;
    }
    if (kind !== 'standalone') {
      return { file: path.join(configDir, file), kind, source, standalone, tsdownConfig };
    }
  }
  return undefined;
}

// `pack.sourcemap`, `pack.dts.sourcemap`, or `vp pack --sourcemap` requests declaration maps.
function usesSourcemaps(project: Project, source: string): boolean {
  if (/\bsourcemap\b(?!\s*:\s*false\b)/.test(source)) {
    return true;
  }
  const { scripts } = parseJsonObject(fs.readFileSync(project.file, 'utf8'));
  return (
    isObjectValue(scripts) &&
    Object.values(scripts).some(
      (script) => typeof script === 'string' && /\bvp\s+pack\b.*\s--sourcemap\b/.test(script),
    )
  );
}

// TypeScript 7.0 supplied the native CLI but lacks the API that tsgo now needs.
function compilerKind(
  dir: string,
  spec?: string,
  resolveCatalog?: CatalogDependencyResolver,
): 'classic' | '7.0' | 'native' | undefined {
  if (!spec) {
    return 'classic';
  }
  const range = spec.startsWith('catalog:') ? resolveCatalog?.(spec, 'typescript') : spec;
  if (!range || !normalizeRange(range)) {
    return undefined;
  }
  const options = { includePrerelease: true };
  if (isRangeSubset(range, '<7.0.0-0', options)) {
    return 'classic';
  }
  if (isRangeSubset(range, '>=7.0.0-0 <7.1.0-0', options)) {
    return '7.0';
  }
  if (isRangeSubset(range, '>=7.1.0-0', options)) {
    return 'native';
  }
  const installed = detectPackageMetadata(dir, 'typescript');
  if (
    installed?.name === 'typescript' &&
    installed.version !== undefined &&
    satisfies(installed.version, range, options)
  ) {
    if (getMajor(installed.version) < 7) {
      return 'classic';
    }
    return installed.version.startsWith('7.0.') ? '7.0' : 'native';
  }
  // A range such as ^7.0.0 is native, but it does not prove that 7.0 is installed.
  return isRangeSubset(range, '>=7.0.0-0', options) ? 'native' : undefined;
}

// The preview also ships a standalone tsgo command and an experimental JS API.
// A workspace member can use the dependency installed by its parent.
function hasOtherPreviewUses(dir: string): boolean {
  return sourceTreeMatches(
    dir,
    (source, file) => {
      const name = path.basename(file);
      if (
        ['pnpm-workspace.yaml', '.yarnrc.yml', 'pnpm-lock.yaml', 'package-lock.json'].includes(name)
      ) {
        return false;
      }
      if (source.includes(PREVIEW)) {
        return true;
      }
      if (name === 'package.json') {
        const { scripts } = parseJsonObject(source);
        return (
          isObjectValue(scripts) &&
          Object.values(scripts).some(
            (script) => typeof script === 'string' && /\btsgo\b/.test(script),
          )
        );
      }
      return (
        /(?:^|[\s"'`])tsgo(?:\s+-|\s*$)/m.test(source) ||
        /\b(?:spawn|execFile)(?:Sync)?\s*\(\s*['"]tsgo['"]/.test(source)
      );
    },
    {
      crossPackageBoundaries: true,
      includeExtensionless: true,
      includePackageReferences: true,
      matchesPackage: (_dir, pkg) => !!pkg.peerDependencies?.[PREVIEW],
      fileNamePattern: /\.(?:sh|ps1|cmd|bat|jsonc?|ya?ml)$|^Makefile$/,
    },
  );
}

function realpath(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

// The TypeScript that the installed core loads. `fromRoot` means that core finds
// TypeScript in the root `node_modules`, where a root dependency selects it.
type InstalledCompiler = { fromRoot: boolean; path?: string; version?: string };

type NativePack = {
  project: Project;
  pack: PackGenerator;
  owner: Project;
  compiler: Project;
  // The declared range or the installed version. Nothing when no TypeScript exists.
  typescript: string | undefined;
  installed: InstalledCompiler | undefined;
};

function resolvesCompiler(dir: string, target: string): boolean {
  const installed = detectPackageMetadata(dir, 'typescript');
  return !!installed && realpath(installed.path) === target;
}

// Find a package from `dir` in the `node_modules` directories that Node searches.
// NODE_PATH can also name a package that the workspace does not install.
function findInstalled(
  dir: string,
  name: string,
): { path: string; modules: string; pkg: JsonObject } | undefined {
  for (let current = realpath(dir); ; current = path.dirname(current)) {
    const modules = path.join(current, 'node_modules');
    const file = path.join(modules, name, 'package.json');
    if (path.basename(current) !== 'node_modules' && fs.existsSync(file)) {
      try {
        return { path: realpath(path.dirname(file)), modules, pkg: readJsonFile(file) };
      } catch {
        return undefined;
      }
    }
    if (current === path.dirname(current)) {
      return undefined;
    }
  }
}

// Returns nothing until the CLI and core are installed for the package in `dir`.
function installedCompiler(dir: string, root: Project): InstalledCompiler | undefined {
  const vitePlus = findInstalled(dir, 'vite-plus');
  if (!vitePlus) {
    return undefined;
  }
  // Follow the `vite/pack` import. Older CLIs depended on core by its package name.
  const vite = findInstalled(vitePlus.path, 'vite');
  const core =
    vite?.pkg.name === VITE_PLUS_CORE_NAME
      ? vite
      : findInstalled(vitePlus.path, VITE_PLUS_CORE_NAME);
  if (!core) {
    return undefined;
  }
  const typescript = findInstalled(core.path, 'typescript');
  const version = typescript?.pkg.version;
  return {
    // Without a TypeScript, core would also find one that the root installs.
    fromRoot: !typescript || typescript.modules === path.join(realpath(root.dir), 'node_modules'),
    path: typescript?.path,
    version: typeof version === 'string' ? version : undefined,
  };
}

// Vite+ and its core alias accept the target version.
const TOOLCHAIN_PACKAGES: ReadonlySet<string> = new Set([
  'typescript',
  PREVIEW,
  'vite',
  'vite-plus',
]);
const REPLACED_PACKAGES: ReadonlySet<string> = new Set(REMOVE_PACKAGES);

type ClassicCheck = { reason?: string; unchecked: boolean };
type ToolCheck = { tool?: string; unchecked: boolean };
// `deferred` means that migration changed nothing and needs installed dependencies.
export type NativePreviewMigration = { changed: boolean; warnings: Array<string>; deferred?: true };

// A tool such as knip or TypeDoc loads the TypeScript that satisfies its peer range.
// Only an installed manifest has that range, so report dependencies that are missing.
function classicCompilerTool(project: Project, target: string | undefined): ToolCheck {
  let unchecked = false;
  for (const field of INSTALL_FIELDS) {
    for (const name of Object.keys(project.pkg[field] ?? {})) {
      // Migration removes a tool that Vite+ replaces, such as tsdown, unless the
      // package also declares it at runtime.
      if (
        TOOLCHAIN_PACKAGES.has(name) ||
        (REPLACED_PACKAGES.has(name) && !declaresRuntimeDependency(project.pkg, name))
      ) {
        continue;
      }
      const installed = detectPackageMetadata(project.dir, name);
      if (!installed) {
        // An optional dependency can be absent on this platform.
        unchecked ||= field !== 'optionalDependencies';
        continue;
      }
      const manifest = readPackageJsonIfExists(path.join(installed.path, 'package.json'));
      const peer = manifest?.peerDependencies?.typescript;
      if (
        peer &&
        normalizeRange(peer) &&
        !satisfies(TYPESCRIPT, peer) &&
        (!target || resolvesCompiler(installed.path, target))
      ) {
        return { tool: name, unchecked };
      }
    }
  }
  return { unchecked };
}

function importsClassicCompiler(source: string): boolean {
  return /\b(?:from\s*|(?:import|require)\s*\(\s*)['"]typescript(?:\/lib\/typescript(?:\.js)?)?['"]/.test(
    source,
  );
}

// A shared TypeScript install can also supply a library's peer, an existing build
// script that imports the classic compiler API, a tool, or a classic declaration
// config. TypeScript 7 drops that API, so these keep the compiler below version 7.
function classicCompilerReason(
  { compiler, installed }: NativePack,
  root: Project,
  projects: ReadonlyArray<Project>,
  classicPack: string | undefined,
): ClassicCheck {
  const rootDir = root.dir;
  if (classicPack) {
    return {
      reason: `${displayRelative(classicPack, rootDir)} selects a declaration generator that needs the classic TypeScript API from the same compiler`,
      unchecked: false,
    };
  }
  let unchecked = false;
  // Each package that resolves the root TypeScript shares it with core.
  const target = installed?.fromRoot ? installed.path : undefined;
  for (const project of projects) {
    const { dir, file, pkg } = project;
    const sharesCompiler = target
      ? resolvesCompiler(dir, target)
      : project === compiler || (compiler === root && !installField(pkg, 'typescript'));
    if (sharesCompiler) {
      const peer = pkg.peerDependencies?.typescript;
      if (peer && !satisfies(TYPESCRIPT, peer)) {
        return {
          reason: `${displayRelative(file, rootDir)} declares a TypeScript peer range that excludes ${TYPESCRIPT}`,
          unchecked,
        };
      }
      if (sourceTreeMatches(dir, importsClassicCompiler)) {
        return {
          reason: `the package of ${displayRelative(file, rootDir)} imports the classic TypeScript API`,
          unchecked,
        };
      }
    } else if (!target) {
      continue;
    }
    // A hoisted tool can load core's TypeScript even if the package that
    // declares the tool has a private compiler.
    const check = classicCompilerTool(project, installed?.path);
    unchecked ||= sharesCompiler && check.unchecked;
    if (check.tool) {
      return {
        reason: `${check.tool} in ${displayRelative(file, rootDir)} declares a TypeScript peer range that excludes ${TYPESCRIPT}`,
        unchecked,
      };
    }
  }
  return { unchecked };
}

// `vp migrate` in Vite+ 1.10 and 1.11 pinned these TypeScript prereleases and
// removed the preview dependency, so `migrateNativePreviewPack` skips the package.
// A project that adopts Vite+ can also pin them. Core no longer accepts them as
// peers: with a direct `vite` alias to core, npm rejects every later install that
// runs without `--force`. The target version is the stable release of the same
// TypeScript 7.1 line.
const TYPESCRIPT_PRERELEASE_PINS: ReadonlySet<string> = new Set(['7.1.0-beta', '7.1.1-rc']);

/**
 * Upgrade the exact TypeScript prereleases that core no longer accepts as peers.
 * Returns the directories of the changed packages.
 */
export function upgradeTypeScriptPrereleasePins(
  workspace: Pick<WorkspaceInfoOptional, 'rootDir' | 'packages'>,
  report: MigrationReport,
): Array<string> {
  const changed: Array<string> = [];
  for (const { dir, file, pkg } of readProjects(workspace)) {
    const pinned = INSTALL_FIELDS.flatMap((field) => {
      const deps = pkg[field];
      const spec = deps?.typescript;
      return deps && spec && TYPESCRIPT_PRERELEASE_PINS.has(spec) ? [deps] : [];
    });
    if (pinned.length === 0) {
      continue;
    }
    reportTypeScriptUpgrade(report, dir, workspace.rootDir, pinned[0].typescript);
    for (const deps of pinned) {
      deps.typescript = TYPESCRIPT;
    }
    // npm reads overrides from the root manifest and rejects one that differs from
    // the direct dependency. A `$typescript` reference already follows it.
    const { overrides } = pkg as DependencyBag & { overrides?: JsonValue };
    if (
      dir === workspace.rootDir &&
      isObjectValue(overrides) &&
      typeof overrides.typescript === 'string' &&
      TYPESCRIPT_PRERELEASE_PINS.has(overrides.typescript)
    ) {
      overrides.typescript = TYPESCRIPT;
    }
    writeJsonFile(file, pkg);
    changed.push(dir);
  }
  return changed;
}

/**
 * Migrate only packages that selected the preview compiler for declaration emit.
 * With `deferUnchecked`, an upgrade that depends on uninstalled dependencies
 * changes nothing and returns `deferred`, so the caller can install first.
 */
export function migrateNativePreviewPack(
  workspace: Pick<
    WorkspaceInfoOptional,
    'rootDir' | 'packages' | 'packageManager' | 'packageManagerVersion'
  >,
  report: MigrationReport,
  options: { deferUnchecked?: boolean; convertYarnPnp?: boolean } = {},
): NativePreviewMigration {
  const warnings: Array<string> = [];
  let changed = false;
  let resolveCatalog: CatalogDependencyResolver | undefined;
  const projects = readProjects(workspace);
  const root = projects.find(({ dir }) => dir === workspace.rootDir);
  if (!root || !projects.some((project) => declaresPreview(project) || typeScriptSpec(project))) {
    return { changed, warnings };
  }
  const rootProvider = installField(root.pkg, PREVIEW) ? root : undefined;
  const packs = projects.flatMap((project) => {
    const pack = packGenerator(project.dir, workspace.rootDir);
    const owner = declaresPreview(project) ? project : rootProvider;
    return pack ? [{ project, pack, owner }] : [];
  });
  // A member can declare TypeScript 7 while its hoisted core loads TypeScript 6.
  // Check for preview use before relying on the pre-install compiler guess.
  const usesPreview = packs.some(({ pack, owner }) => owner && pack.kind !== 'classic');
  // Explicit tsgo also needs a warning on TypeScript 7.0 without the preview.
  // A warning alone must not trigger an install or change the compiler.
  if (!usesPreview && !packs.some(({ pack }) => pack.kind === 'tsgo')) {
    return { changed, warnings };
  }
  // The new node_modules layout can hoist core to a different compiler.
  if (usesPreview && options.convertYarnPnp) {
    return { changed, warnings, deferred: true };
  }
  const rootTypeScript = typeScriptSpec(root);
  // Each compiler under review, and the first config that put it under review.
  const reviewCompiler = new Map<Project, string>();
  const retainPreview = new Set<Project>();
  // Compilers that a config with a classic declaration generator also loads.
  const classicPacks = new Map<Project, string>();
  // Native configs that need manual review. Migration must not change them.
  const reviewFiles = new Set<string>();
  const nativePacks: Array<NativePack> = [];
  // For each config, a compiler that already builds it with TypeScript 7.
  const typescript7Users = new Map<string, Project>();
  const warnedConfigs = new Set<string>();
  let unresolvedCompiler = false;

  for (const { project, pack, owner } of packs) {
    if (!usesPreview && pack.kind !== 'tsgo') {
      continue;
    }
    // pnpm gives core the TypeScript of the package that declares `vite-plus`, with
    // each of its linkers. With npm, Yarn and Bun, core loads the TypeScript that
    // Node finds from core's directory: the root TypeScript, unless a nearer one
    // exists. A member's core has no directory before the install, so that
    // decision waits.
    const cliProvider: Project = installField(project.pkg, 'vite-plus') ? project : root;
    const pnpm = workspace.packageManager === PackageManager.pnpm;
    const installed = pnpm ? undefined : installedCompiler(project.dir, root);
    unresolvedCompiler ||= usesPreview && !installed && cliProvider !== root && !pnpm;
    const compiler: Project = installed?.fromRoot ? root : cliProvider;
    if (pack.kind === 'classic') {
      if (!classicPacks.has(compiler)) {
        classicPacks.set(compiler, pack.file);
      }
      continue;
    }
    const effective = typeScriptSpec(compiler) ?? rootTypeScript ?? installed?.version;
    if (effective?.startsWith('catalog:') && workspace.packageManager) {
      resolveCatalog ??= createCatalogDependencyResolver(
        workspace.rootDir,
        workspace.packageManager,
        workspace.packageManagerVersion,
      );
    }
    const kind = compilerKind(compiler.dir, effective, resolveCatalog);
    if (kind === 'native' || kind === '7.0') {
      if (kind === '7.0' && pack.kind === 'tsgo' && !warnedConfigs.has(pack.file)) {
        warnedConfigs.add(pack.file);
        warnings.push(
          `Review ${displayRelative(pack.file, workspace.rootDir)}. The tsgo declaration generator no longer supports TypeScript 7.0. Remove dts.generator to let vp pack select a generator, or install TypeScript 7.1 or later.`,
        );
      }
      // Migration must not select the classic generator for a TypeScript 7 user.
      if (!typescript7Users.has(pack.file)) {
        typescript7Users.set(pack.file, compiler);
      }
      continue;
    }
    if (!owner) {
      continue;
    }
    if (pack.kind === 'manual' || kind === undefined || owner.pkg.peerDependencies?.[PREVIEW]) {
      retainPreview.add(owner);
      if (!reviewCompiler.has(compiler)) {
        reviewCompiler.set(compiler, pack.file);
      }
      reviewFiles.add(pack.file);
      warnings.push(
        `Review ${displayRelative(pack.file, workspace.rootDir)}. For native declaration emit, install typescript@${TYPESCRIPT} or set dts.tsgo.moduleUrl to a compatible compiler. Check custom tsgo.path and other uses of ${PREVIEW} before removing it.`,
      );
      continue;
    }
    nativePacks.push({ project, pack, owner, compiler, typescript: effective, installed });
  }

  // A compiler that something needs as classic TypeScript keeps its version. The
  // packages that load it build declarations with the classic `tsc` generator.
  const upgrades = new Set<Project>();
  const keepClassic = new Map<Project, string>();
  let unchecked = false;
  for (const nativePack of nativePacks) {
    const { compiler } = nativePack;
    if (reviewCompiler.has(compiler) || upgrades.has(compiler) || keepClassic.has(compiler)) {
      continue;
    }
    const check = classicCompilerReason(nativePack, root, projects, classicPacks.get(compiler));
    if (check.reason) {
      keepClassic.set(compiler, check.reason);
    } else {
      upgrades.add(compiler);
      unchecked ||= check.unchecked;
    }
  }
  // An upgrade could break a tool whose manifest is not installed yet, or change
  // a compiler that core does not load.
  if ((unchecked || unresolvedCompiler) && options.deferUnchecked) {
    return { changed: false, warnings: [], deferred: true };
  }
  // One config builds every package that loads it, so they must use one generator.
  for (let selectionChanged = true; selectionChanged;) {
    selectionChanged = false;
    const classicFiles = new Set(
      nativePacks.flatMap(({ compiler, pack }) => (keepClassic.has(compiler) ? [pack.file] : [])),
    );
    for (const { compiler, pack } of nativePacks) {
      if (upgrades.has(compiler) && classicFiles.has(pack.file)) {
        upgrades.delete(compiler);
        keepClassic.set(
          compiler,
          `another package that loads ${displayRelative(pack.file, workspace.rootDir)} keeps classic TypeScript`,
        );
        selectionChanged = true;
      }
    }
  }
  // A package that builds the config with TypeScript 7, after the upgrade or already
  // before migration. The config must keep `tsgo` for that package.
  const findTypescript7User = (file: string) =>
    nativePacks.find((entry) => entry.pack.file === file && upgrades.has(entry.compiler))
      ?.compiler ?? typescript7Users.get(file);
  const classicConfigs = new Map<
    string,
    { pack: PackGenerator; compiler: Project; reason: string; typescript: string | undefined }
  >();
  for (const { compiler, pack, typescript } of nativePacks) {
    const reason = keepClassic.get(compiler);
    if (reason && !classicConfigs.has(pack.file)) {
      classicConfigs.set(pack.file, { pack, compiler, reason, typescript });
    }
  }
  for (const [file, { pack, compiler, reason, typescript }] of classicConfigs) {
    const config = displayRelative(file, workspace.rootDir);
    // A package that builds the config with TypeScript 7 cannot run `tsc`.
    const typescript7User = findTypescript7User(file);
    // JSON configs cannot keep the rewritten JavaScript syntax, and `tsc` needs
    // a classic TypeScript, which a package that only has the preview lacks.
    const source =
      typescript7User || file.endsWith('.json') || reviewFiles.has(file) || !typescript
        ? null
        : rewriteNativePreviewPackConfigToTsc(pack.source, pack.standalone, pack.tsdownConfig);
    if (source) {
      fs.writeFileSync(file, source);
      changed = true;
      warnings.push(
        `Changed ${config} to build declarations with the classic tsc generator, because ${reason}. To use tsgo, upgrade typescript to 7.1 or later and select generator: 'tsgo' again.`,
      );
      continue;
    }
    for (const entry of nativePacks) {
      if (entry.pack.file === file) {
        keepClassic.delete(entry.compiler);
      }
    }
    if (typescript7User) {
      warnings.push(
        `Review ${config}. ${displayRelative(typescript7User.file, workspace.rootDir)} builds it with TypeScript 7, which needs generator: 'tsgo'. The TypeScript compiler of ${displayRelative(compiler.file, workspace.rootDir)} also builds it and must keep classic TypeScript, because ${reason}. Migration kept ${config} and ${PREVIEW} unchanged. Give these packages separate configs, or keep generator: 'tsgo' and set dts.tsgo.moduleUrl to a compatible compiler.`,
      );
      continue;
    }
    warnings.push(
      `Review ${config}. ${typescript ? 'Keep' : 'Install'} TypeScript 6 or older and select generator: 'tsc', because ${reason}.`,
    );
  }
  // A reviewed compiler keeps its version, so the other `tsgo` configs that load it
  // keep the preview and can fail to build declarations. Name each of them after the
  // final generator and compiler decisions. A config that migration changed to `tsc`,
  // or reported for classic TypeScript, already has its own message.
  for (const { compiler, pack } of nativePacks) {
    const reviewed = reviewCompiler.get(compiler);
    if (reviewed === undefined || reviewFiles.has(pack.file) || classicConfigs.has(pack.file)) {
      continue;
    }
    const config = displayRelative(pack.file, workspace.rootDir);
    const reviewedConfig = displayRelative(reviewed, workspace.rootDir);
    // Only this compiler can change when another package builds the config with TypeScript 7.
    const typescript7User = findTypescript7User(pack.file);
    if (typescript7User) {
      const manifest = displayRelative(compiler.file, workspace.rootDir);
      warnings.push(
        `Review ${config}. It loads the TypeScript compiler of ${manifest}, which also builds ${reviewedConfig} and needs review, so migration kept ${PREVIEW}. Install typescript@${TYPESCRIPT} in ${manifest}. Keep generator: 'tsgo', because ${displayRelative(typescript7User.file, workspace.rootDir)} builds ${config} with TypeScript 7.`,
      );
    } else {
      warnings.push(
        `Review ${config}. It loads the same TypeScript compiler as ${reviewedConfig}, which needs review, so migration kept ${PREVIEW}. Install typescript@${TYPESCRIPT}, or keep TypeScript 6 or older and select generator: 'tsc'.`,
      );
    }
  }
  const removePreview = new Set<Project>();
  for (const { compiler, owner } of nativePacks) {
    const migrated = upgrades.has(compiler) || keepClassic.has(compiler);
    (migrated ? removePreview : retainPreview).add(owner);
  }
  // The TypeScript 7 generator maps declarations to the TypeScript sources only when
  // the tsconfig enables declaration maps. Otherwise the maps point to intermediate files.
  const tsconfigs = new Set<string>();
  for (const { project, compiler, pack } of nativePacks) {
    const tsconfig = findNearestTsconfig(project.dir);
    if (
      !upgrades.has(compiler) ||
      !tsconfig ||
      tsconfigs.has(tsconfig) ||
      !usesSourcemaps(project, pack.source) ||
      readTsconfigBooleanOption(tsconfig, 'declarationMap')
    ) {
      continue;
    }
    tsconfigs.add(tsconfig);
    warnings.push(
      `Set compilerOptions.declarationMap: true in ${displayRelative(tsconfig, workspace.rootDir)}. With TypeScript 7, vp pack needs it to write declaration maps that point to the TypeScript sources.`,
    );
  }
  for (const project of projects) {
    const { dir, file, pkg } = project;
    const tsField = upgrades.has(project) && (installField(pkg, 'typescript') ?? 'devDependencies');
    let remove = removePreview.has(project) && !retainPreview.has(project);
    if (remove && hasOtherPreviewUses(dir)) {
      warnings.push(
        `Kept ${PREVIEW} in ${displayRelative(file, workspace.rootDir)} for other uses of its CLI or API.`,
      );
      remove = false;
    }
    if (!tsField && !remove) {
      continue;
    }
    if (tsField) {
      const deps = (pkg[tsField] ??= {});
      reportTypeScriptUpgrade(report, dir, workspace.rootDir, deps.typescript);
      deps.typescript = TYPESCRIPT;
    }
    if (remove) {
      for (const field of INSTALL_FIELDS) {
        delete pkg[field]?.[PREVIEW];
      }
    }
    writeJsonFile(file, pkg);
    changed = true;
  }
  // Members that inherit one config can report the same review.
  return { changed, warnings: [...new Set(warnings)] };
}
