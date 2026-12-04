import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PackageManager } from '../../types/index.ts';
import { NATIVE_DTS_TYPESCRIPT_VERSION } from '../../utils/constants.ts';
import type { JsonObject } from '../../utils/json.ts';
import { readJsonFile } from '../../utils/json.ts';
import {
  migrateNativePreviewPack,
  upgradeTypeScriptPrereleasePins,
} from '../migrator/native-preview.ts';
import { createMigrationReport } from '../report.ts';

const preview = { '@typescript/native-preview': '7.0.0-dev.20260707.2' };
const nativeConfig = "export default { pack: { dts: { generator: 'tsgo' } } };";
const classicConfig = "export default { pack: { dts: { generator: 'tsc' } } };";
const upgraded = NATIVE_DTS_TYPESCRIPT_VERSION;

describe('native-preview declaration migration', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-preview-migration-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, content: string | JsonObject) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
    return target;
  }

  function migrateWith(
    packageManager: PackageManager,
    options: { deferUnchecked?: boolean; convertYarnPnp?: boolean },
    ...members: Array<string>
  ) {
    return migrateNativePreviewPack(
      {
        rootDir: root,
        packages: members.map((name) => ({ name, path: `packages/${name}` })),
        packageManager,
        packageManagerVersion: packageManager === PackageManager.pnpm ? '11.24.0' : '11.19.1',
      },
      createMigrationReport(),
      options,
    );
  }

  function migrate(...members: Array<string>) {
    return migrateWith(PackageManager.pnpm, {}, ...members);
  }

  // The existing-project flow runs before the install and can defer the decision.
  function migrateBeforeInstall(
    packageManager: PackageManager = PackageManager.pnpm,
    ...members: Array<string>
  ) {
    return migrateWith(packageManager, { deferUnchecked: true }, ...members);
  }

  it('upgrades the shared compiler for an inheriting library and preserves a sibling compiler', () => {
    const manifest = write('package.json', {
      devDependencies: { typescript: '5.9.3', ...preview },
    });
    const library = write('packages/library/package.json', { name: 'library' });
    write('packages/library/vite.config.ts', nativeConfig);
    const sibling = { name: 'classic', devDependencies: { typescript: '6.0.3' } };
    const classic = write('packages/classic/package.json', sibling);

    expect(migrate('library', 'classic')).toEqual({ changed: true, warnings: [] });
    expect(readJsonFile(manifest)).toEqual({ devDependencies: { typescript: upgraded } });
    expect(readJsonFile(library)).toEqual({ name: 'library' });
    expect(readJsonFile(classic)).toEqual(sibling);
  });

  it('replaces the library catalog reference without changing its other consumers', () => {
    const catalog = 'packages:\n  - packages/*\ncatalog:\n  typescript: 5.9.3\n';
    const yaml = write('pnpm-workspace.yaml', catalog);
    const manifest = write('package.json', {
      devDependencies: { ...preview, typescript: 'catalog:' },
    });
    // The library's own toolchain loads its own compiler.
    const library = write('packages/library/package.json', {
      devDependencies: { typescript: 'catalog:', 'vite-plus': '^1.6.0' },
    });
    write('packages/library/vite.config.ts', nativeConfig);
    const classic = write('packages/classic/package.json', {
      devDependencies: { typescript: 'catalog:' },
    });

    expect(migrate('library', 'classic')).toEqual({ changed: true, warnings: [] });
    expect(readJsonFile(library)).toEqual({
      devDependencies: { typescript: upgraded, 'vite-plus': '^1.6.0' },
    });
    expect(readJsonFile(manifest)).toEqual({ devDependencies: { typescript: 'catalog:' } });
    expect(readJsonFile(classic)).toEqual({ devDependencies: { typescript: 'catalog:' } });
    expect(fs.readFileSync(yaml, 'utf8')).toBe(catalog);
  });

  it.each([
    [
      'a typecheck script',
      'packages/app/package.json',
      { name: 'app', scripts: { typecheck: 'tsgo --noEmit' } },
    ],
    [
      'a compiler API import',
      'packages/app/codegen.mjs',
      "import * as ts from '@typescript/native-preview/unstable/async';",
    ],
  ] as const)('keeps the shared preview package for %s', (_, file, content) => {
    const manifest = write('package.json', {
      devDependencies: { typescript: '5.9.3', ...preview },
    });
    write('vite.config.ts', nativeConfig);
    write('packages/app/package.json', { name: 'app' });
    write(file, content);

    const result = migrate('app');
    expect(result.changed).toBe(true);
    expect(result.warnings).toEqual([expect.stringContaining('@typescript/native-preview')]);
    expect(readJsonFile(manifest)).toEqual({
      devDependencies: { typescript: upgraded, ...preview },
    });
  });

  it.each([
    ['a dynamic generator', '{ generator: process.env.DTS_GENERATOR }'],
    ['a custom native executable', "{ generator: 'tsgo', tsgo: { path: './tools/tsgo' } }"],
  ])('requests review for %s and preserves the config and manifest', (_, dts) => {
    const pkg = { devDependencies: { typescript: '6.0.3', ...preview } };
    const manifest = write('package.json', pkg);
    const contents = `export default { pack: { dts: ${dts} } };`;
    const config = write('vite.config.ts', contents);

    expect(migrate()).toEqual({
      changed: false,
      warnings: [expect.stringContaining('vite.config.ts')],
    });
    expect(fs.readFileSync(manifest, 'utf8')).toBe(JSON.stringify(pkg));
    expect(fs.readFileSync(config, 'utf8')).toBe(contents);
  });

  it('builds declarations with tsc for a package with a classic compiler peer contract', () => {
    const manifest = write('package.json', {
      devDependencies: { typescript: '6.0.3', ...preview },
      peerDependencies: { typescript: '^5 || ^6' },
    });
    const config = write('vite.config.ts', nativeConfig);

    expect(migrate()).toEqual({
      changed: true,
      warnings: [
        expect.stringContaining(
          'Changed vite.config.ts to build declarations with the classic tsc generator, because package.json declares',
        ),
      ],
    });
    expect(readJsonFile(manifest)).toEqual({
      devDependencies: { typescript: '6.0.3' },
      peerDependencies: { typescript: '^5 || ^6' },
    });
    expect(fs.readFileSync(config, 'utf8')).toBe(classicConfig);
  });

  it.each([
    [
      'a public preview peer',
      { devDependencies: { typescript: '6.0.3' }, peerDependencies: preview },
      'vite.config.ts',
    ],
    [
      'a custom compiler package',
      { devDependencies: { typescript: 'npm:@example/typescript@6.0.3', ...preview } },
      'vite.config.ts',
    ],
  ] as const)('requests review before changing %s', (_, pkg, file) => {
    const manifest = write('package.json', pkg);
    write('vite.config.ts', nativeConfig);

    expect(migrate()).toEqual({
      changed: false,
      warnings: [expect.stringContaining(file)],
    });
    expect(fs.readFileSync(manifest, 'utf8')).toBe(JSON.stringify(pkg));
  });

  it('respects the peer contract of a library that inherits the workspace compiler', () => {
    const manifest = write('package.json', {
      devDependencies: { typescript: '6.0.3', ...preview },
    });
    const plugin = { name: 'compiler-plugin', peerDependencies: { typescript: '^5 || ^6' } };
    const member = write('packages/compiler-plugin/package.json', plugin);
    const config = write('packages/compiler-plugin/vite.config.ts', nativeConfig);

    expect(migrate('compiler-plugin')).toEqual({
      changed: true,
      warnings: [expect.stringContaining('because packages/compiler-plugin/package.json declares')],
    });
    expect(readJsonFile(manifest)).toEqual({ devDependencies: { typescript: '6.0.3' } });
    expect(fs.readFileSync(member, 'utf8')).toBe(JSON.stringify(plugin));
    expect(fs.readFileSync(config, 'utf8')).toBe(classicConfig);
  });

  it('preserves the shared compiler when a sibling uses its code generation API', () => {
    const manifest = write('package.json', {
      devDependencies: { typescript: '6.0.3', ...preview },
    });
    write('packages/library/package.json', { name: 'library' });
    const config = write('packages/library/vite.config.ts', nativeConfig);
    write('packages/codegen/package.json', {
      name: 'codegen',
      scripts: { build: 'node build.mjs' },
    });
    write(
      'packages/codegen/build.mjs',
      "import ts from 'typescript';\nconst program = ts.createProgram(['src/index.ts'], {});\nprogram.emit();",
    );

    expect(migrate('library', 'codegen')).toEqual({
      changed: true,
      warnings: [
        expect.stringContaining(
          'because the package of packages/codegen/package.json imports the classic TypeScript API',
        ),
      ],
    });
    expect(readJsonFile(manifest)).toEqual({ devDependencies: { typescript: '6.0.3' } });
    expect(fs.readFileSync(config, 'utf8')).toBe(classicConfig);
  });

  // Only the root supplies the CLI. pnpm links separate declarations to one store entry.
  function linkPnpmCompiler(members: ReadonlyArray<string>, rootHasTypeScript: boolean) {
    const store = 'node_modules/.pnpm';
    const cliModules = `${store}/vite-plus@1.6.0/node_modules`;
    const compiler = `${store}/typescript@6.0.3/node_modules/typescript`;
    write(`${cliModules}/vite-plus/package.json`, { name: 'vite-plus' });
    write(`${cliModules}/vite/package.json`, { name: '@voidzero-dev/vite-plus-core' });
    write(`${compiler}/package.json`, { name: 'typescript', version: '6.0.3' });
    fs.symlinkSync(
      path.join(root, cliModules, 'vite-plus'),
      path.join(root, 'node_modules/vite-plus'),
      'junction',
    );

    const dirs = [cliModules, ...members.map((name) => `packages/${name}/node_modules`)];
    if (rootHasTypeScript) {
      dirs.push('node_modules');
    }
    for (const dir of dirs) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.symlinkSync(path.join(root, compiler), path.join(root, dir, 'typescript'), 'junction');
    }
  }

  it.each([
    ['before install', true, undefined],
    ['with a root TypeScript link', true, ['library']],
    ['with the app first', false, ['app', 'library']],
    ['with the library first', false, ['library', 'app']],
  ] as const)(
    'upgrades the inherited pnpm root compiler %s',
    (_, rootHasTypeScript, linkedMembers) => {
      const manifest = write('package.json', {
        devDependencies: {
          ...(rootHasTypeScript && { typescript: '6.0.3' }),
          'vite-plus': '^1.6.0',
          ...preview,
        },
      });
      const pkg = { devDependencies: { typescript: '6.0.3' } };
      const members = linkedMembers ?? ['library'];
      const files = members.map((name) => write(`packages/${name}/package.json`, pkg));
      write('packages/library/vite.config.ts', nativeConfig);
      if (linkedMembers) {
        linkPnpmCompiler(linkedMembers, rootHasTypeScript);
      }

      expect(migrate(...members)).toEqual({ changed: true, warnings: [] });
      expect(readJsonFile(manifest)).toEqual({
        devDependencies: { typescript: upgraded, 'vite-plus': '^1.6.0' },
      });
      for (const file of files) {
        expect(readJsonFile(file)).toEqual(pkg);
      }
    },
  );

  it('preserves a shared compiler that a sibling loads with the classic generator', () => {
    const manifest = write('package.json', {
      devDependencies: { typescript: '5.9.3', 'vite-plus': '^1.6.0', ...preview },
    });
    write('packages/library/package.json', { name: 'library' });
    const config = write('packages/library/vite.config.ts', nativeConfig);
    write('packages/classic/package.json', { name: 'classic' });
    write(
      'packages/classic/vite.config.ts',
      "export default { pack: { dts: { generator: 'tsc' } } };",
    );

    expect(migrate('library', 'classic')).toEqual({
      changed: true,
      warnings: [expect.stringContaining('because packages/classic/vite.config.ts selects')],
    });
    expect(readJsonFile(manifest)).toEqual({
      devDependencies: { typescript: '5.9.3', 'vite-plus': '^1.6.0' },
    });
    expect(fs.readFileSync(config, 'utf8')).toBe(classicConfig);
  });

  function installTypeDoc(typescriptPeer: string) {
    write('node_modules/typedoc/package.json', {
      name: 'typedoc',
      version: '0.28.19',
      peerDependencies: { typescript: typescriptPeer },
    });
  }

  it.each([
    [
      'keeps the compiler for',
      '5.0.x || 5.9.x',
      [expect.stringContaining('because typedoc in package.json declares')],
      { typescript: '5.9.3', typedoc: '0.28.19' },
      classicConfig,
    ],
    [
      'upgrades the compiler for',
      `^5.0.0 || ~${upgraded}`,
      [],
      { typescript: upgraded, typedoc: '0.28.19' },
      nativeConfig,
    ],
  ])('%s a direct tool with the TypeScript peer %s', (_, peer, warnings, deps, contents) => {
    const manifest = write('package.json', {
      devDependencies: { typescript: '5.9.3', typedoc: '0.28.19', ...preview },
    });
    installTypeDoc(peer);
    const config = write('vite.config.ts', nativeConfig);

    expect(migrate()).toEqual({ changed: true, warnings });
    expect(readJsonFile(manifest)).toEqual({ devDependencies: deps });
    expect(fs.readFileSync(config, 'utf8')).toBe(contents);
  });

  it('defers an upgrade until the direct tools are installed', () => {
    const pkg = { devDependencies: { typescript: '5.9.3', typedoc: '0.28.19', ...preview } };
    const manifest = write('package.json', pkg);
    const config = write('vite.config.ts', nativeConfig);

    expect(migrateBeforeInstall()).toEqual({ changed: false, warnings: [], deferred: true });
    expect(fs.readFileSync(manifest, 'utf8')).toBe(JSON.stringify(pkg));
    expect(fs.readFileSync(config, 'utf8')).toBe(nativeConfig);

    // After the install, the tool's peer range keeps the classic compiler.
    installTypeDoc('5.0.x || 5.9.x');
    expect(migrateBeforeInstall()).toEqual({
      changed: true,
      warnings: [expect.stringContaining('because typedoc in package.json declares')],
    });
    expect(fs.readFileSync(config, 'utf8')).toBe(classicConfig);
  });

  function installHoistedCompiler(typescript: string, corePath = 'vite') {
    write('node_modules/typescript/package.json', { name: 'typescript', version: typescript });
    write('node_modules/vite-plus/package.json', { name: 'vite-plus', version: '1.11.0' });
    write(`node_modules/${corePath}/package.json`, {
      name: '@voidzero-dev/vite-plus-core',
      version: '8.4.0',
    });
  }

  it.each([
    ['npm hoists the vite alias', 'vite', {}],
    ['npm deduplicates TypeScript', 'vite', { typescript: '5.9.3' }],
    [
      'the alias is nested under the hoisted CLI',
      'vite-plus/node_modules/vite',
      { typescript: '5.9.3' },
    ],
    ['core is installed by name', '@voidzero-dev/vite-plus-core', {}],
  ] as const)('upgrades the root compiler when %s', (_, corePath, deps) => {
    const manifest = write('package.json', { devDependencies: { typescript: '5.9.3' } });
    const devDependencies = { 'vite-plus': '^1.6.0', ...deps };
    const library = write('packages/library/package.json', {
      name: 'library',
      devDependencies: { ...devDependencies, ...preview },
    });
    write('packages/library/vite.config.ts', nativeConfig);
    installHoistedCompiler('5.9.3', corePath);
    if (corePath === '@voidzero-dev/vite-plus-core') {
      // An upstream Vite is not core. Its private TypeScript is not the compiler.
      write('node_modules/vite/package.json', { name: 'vite' });
      write('node_modules/vite/node_modules/typescript/package.json', { name: 'typescript' });
    }

    expect(migrateBeforeInstall(PackageManager.npm, 'library')).toEqual({
      changed: true,
      warnings: [],
    });
    expect(readJsonFile(manifest)).toEqual({ devDependencies: { typescript: upgraded } });
    expect(readJsonFile(library)).toEqual({ name: 'library', devDependencies });
  });

  it.each(['package.json', 'packages/library/package.json'])(
    'checks TypeDoc in %s when it loads the hoisted compiler',
    (file) => {
      const atRoot = file === 'package.json';
      const tools = { 'vite-plus': '1.11.0', typedoc: '0.28.19' };
      const compiler = { typescript: '6.0.3' };
      const rootDeps = atRoot ? tools : {};
      const libDeps = atRoot ? compiler : { ...compiler, ...tools };
      const manifest = write('package.json', { devDependencies: rootDeps });
      const library = write('packages/library/package.json', {
        devDependencies: { ...libDeps, ...preview },
      });
      const members = ['library'];
      if (!atRoot) {
        write('packages/app/package.json', { devDependencies: compiler });
        members.push('app');
      }
      const config = write('packages/library/vite.config.ts', nativeConfig);
      installHoistedCompiler(compiler.typescript);
      installTypeDoc('6.0.x');

      expect(migrateBeforeInstall(PackageManager.npm, ...members)).toEqual({
        changed: true,
        warnings: [expect.stringContaining(`because typedoc in ${file} declares`)],
      });
      expect(readJsonFile(manifest)).toEqual({ devDependencies: rootDeps });
      expect(readJsonFile(library)).toEqual({ devDependencies: libDeps });
      expect(fs.readFileSync(config, 'utf8')).toBe(classicConfig);
    },
  );

  it.each([
    ['the tool', 'node_modules/typedoc', upgraded, nativeConfig, []],
    [
      'the member',
      'packages/app',
      '6.0.3',
      classicConfig,
      [expect.stringContaining('because typedoc in packages/app/package.json declares')],
    ],
  ] as const)(
    'checks the compiler loaded by TypeDoc when %s has a private copy',
    (_, privateDir, expectedVersion, expectedConfig, warnings) => {
      const deps = { 'vite-plus': '1.11.0', typescript: '6.0.3' };
      const manifest = write('package.json', { devDependencies: { ...deps, ...preview } });
      const config = write('vite.config.ts', nativeConfig);
      write('packages/app/package.json', {
        devDependencies: { typedoc: '0.28.19', typescript: deps.typescript },
      });
      write('packages/app/vite.config.ts', 'export default {};');
      installHoistedCompiler(deps.typescript);
      installTypeDoc('6.0.x');
      write(`${privateDir}/node_modules/typescript/package.json`, {
        name: 'typescript',
        version: deps.typescript,
      });

      expect(migrateBeforeInstall(PackageManager.npm, 'app')).toEqual({
        changed: true,
        warnings,
      });
      expect(readJsonFile(manifest)).toEqual({
        devDependencies: { ...deps, typescript: expectedVersion },
      });
      expect(fs.readFileSync(config, 'utf8')).toBe(expectedConfig);
    },
  );

  function npmMembersWithSharedCompiler(typescript = '5.9.3') {
    const cli = { 'vite-plus': '^1.11.0' };
    const deps = { ...cli, typescript };
    const manifest = write('package.json', { devDependencies: cli });
    const sibling = write('packages/sibling/package.json', { devDependencies: deps });
    const native = write('packages/native/package.json', {
      devDependencies: { ...deps, ...preview },
    });
    installHoistedCompiler(typescript);
    return { cli, deps, manifest, sibling, native };
  }

  it.each([
    [
      'tsc',
      classicConfig,
      {},
      [expect.stringContaining('because packages/sibling/vite.config.ts selects')],
    ],
    ['tsgo', nativeConfig, { typescript: upgraded }, []],
  ] as const)(
    'migrates a hoisted compiler when the other npm member selects %s',
    (_, config, upgrade, warnings) => {
      const { cli, deps, manifest, sibling, native } = npmMembersWithSharedCompiler();
      write('packages/sibling/vite.config.ts', config);
      const file = write('packages/native/vite.config.ts', nativeConfig);

      expect(migrateBeforeInstall(PackageManager.npm, 'native', 'sibling')).toEqual({
        changed: true,
        warnings,
      });
      expect(readJsonFile(manifest)).toEqual({ devDependencies: { ...cli, ...upgrade } });
      expect(readJsonFile(sibling)).toEqual({ devDependencies: deps });
      expect(readJsonFile(native)).toEqual({ devDependencies: deps });
      expect(fs.readFileSync(file, 'utf8')).toBe(config);
    },
  );

  it('keeps the preview when a shared compiler requires tsc and the config is JSON', () => {
    const { deps, native } = npmMembersWithSharedCompiler();
    write('packages/sibling/vite.config.ts', classicConfig);
    const config = { dts: { generator: 'tsgo' } };
    const file = write('packages/native/tsdown.config.json', config);

    expect(migrateBeforeInstall(PackageManager.npm, 'sibling', 'native')).toEqual({
      changed: false,
      warnings: [expect.stringContaining('Review packages/native/tsdown.config.json')],
    });
    expect(readJsonFile(native)).toEqual({ devDependencies: { ...deps, ...preview } });
    expect(readJsonFile(file)).toEqual(config);
  });

  it.each([
    ['7.0.2', [expect.stringContaining('Review packages/native/vite.config.ts')]],
    ['7.1.2', []],
  ] as const)(
    'recognizes hoisted TypeScript %s even when only members declare it',
    (version, warnings) => {
      npmMembersWithSharedCompiler(version);
      write('packages/native/vite.config.ts', nativeConfig);

      expect(migrateBeforeInstall(PackageManager.npm, 'native', 'sibling')).toEqual({
        changed: false,
        warnings,
      });
    },
  );

  it.each([
    ['inherits TypeScript', {}],
    ['declares TypeScript 7 but core might load TypeScript 5', { typescript: '7.0.2' }],
  ] as const)('waits for npm to install core when the member %s', (_, deps) => {
    const pkg = {
      name: 'library',
      devDependencies: { 'vite-plus': '^1.6.0', ...deps, ...preview },
    };
    write('package.json', { devDependencies: { typescript: '5.9.3' } });
    const library = write('packages/library/package.json', pkg);
    write('packages/library/vite.config.ts', nativeConfig);

    expect(migrateBeforeInstall(PackageManager.npm, 'library')).toEqual({
      changed: false,
      warnings: [],
      deferred: true,
    });
    expect(readJsonFile(library)).toEqual(pkg);
  });

  it('installs the compiler at the root when the hoisted core has none', () => {
    const cli = { 'vite-plus': '^1.11.0' };
    const manifest = write('package.json', { devDependencies: cli });
    const library = write('packages/library/package.json', {
      name: 'library',
      devDependencies: { ...cli, ...preview },
    });
    write('packages/library/vite.config.ts', nativeConfig);
    // The preview was the only compiler. npm does not install core's optional peer.
    write('node_modules/vite-plus/package.json', { name: 'vite-plus', version: '1.11.0' });
    write('node_modules/vite/package.json', {
      name: '@voidzero-dev/vite-plus-core',
      version: '8.4.0',
    });

    expect(migrateBeforeInstall(PackageManager.npm, 'library')).toEqual({
      changed: true,
      warnings: [],
    });
    expect(readJsonFile(manifest)).toEqual({ devDependencies: { ...cli, typescript: upgraded } });
    expect(readJsonFile(library)).toEqual({ name: 'library', devDependencies: cli });
  });

  function link(target: string, from: string) {
    fs.mkdirSync(path.dirname(path.join(root, from)), { recursive: true });
    fs.symlinkSync(path.join(root, target), path.join(root, from), 'junction');
  }

  // The library declares the CLI. The root declares TypeScript 5.
  function memberCli(deps: Record<string, string> = {}) {
    const cli = { 'vite-plus': '^1.11.0' };
    const rootPkg = { devDependencies: { typescript: '5.9.3' } };
    const manifest = write('package.json', rootPkg);
    const library = write('packages/library/package.json', {
      name: 'library',
      devDependencies: { ...cli, ...deps, ...preview },
    });
    write('packages/library/vite.config.ts', nativeConfig);
    return { cli, rootPkg, manifest, library };
  }

  it.each([
    ['pnpm before the install', PackageManager.pnpm, false],
    ['pnpm after the install', PackageManager.pnpm, true],
    ['Bun after an isolated install', PackageManager.bun, true],
  ] as const)(
    'adds the compiler to the member that declares the CLI with %s',
    (_, pm, installed) => {
      const { cli, rootPkg, manifest, library } = memberCli();
      if (installed) {
        // The store links the root TypeScript next to core as its peer.
        const compiler = 'node_modules/.store/typescript@5.9.3/node_modules/typescript';
        const cliModules = 'node_modules/.store/vite-plus@1.11.0/node_modules';
        write(`${compiler}/package.json`, { name: 'typescript', version: '5.9.3' });
        write(`${cliModules}/vite-plus/package.json`, { name: 'vite-plus' });
        write(`${cliModules}/vite/package.json`, { name: '@voidzero-dev/vite-plus-core' });
        link(compiler, `${cliModules}/typescript`);
        link(compiler, 'node_modules/typescript');
        link(`${cliModules}/vite-plus`, 'packages/library/node_modules/vite-plus');
      }

      expect(migrateBeforeInstall(pm, 'library')).toEqual({ changed: true, warnings: [] });
      expect(readJsonFile(manifest)).toEqual(rootPkg);
      expect(readJsonFile(library)).toEqual({
        name: 'library',
        devDependencies: { ...cli, typescript: upgraded },
      });
    },
  );

  it('upgrades the pnpm member that declares the CLI when pnpm hoists core', () => {
    const cli = { 'vite-plus': '^1.11.0' };
    const manifest = write('package.json', { private: true });
    const library = write('packages/library/package.json', {
      name: 'library',
      devDependencies: { ...cli, typescript: '5.9.3', ...preview },
    });
    write('packages/library/vite.config.ts', nativeConfig);
    // With `nodeLinker: hoisted`, pnpm still gives core the library's TypeScript.
    installHoistedCompiler('5.9.3');

    expect(migrateBeforeInstall(PackageManager.pnpm, 'library')).toEqual({
      changed: true,
      warnings: [],
    });
    expect(readJsonFile(manifest)).toEqual({ private: true });
    expect(readJsonFile(library)).toEqual({
      name: 'library',
      devDependencies: { ...cli, typescript: upgraded },
    });
  });

  it("upgrades the root compiler that core loads with Yarn's pnpm linker", () => {
    const deps = { typescript: '5.9.3' };
    const { cli, manifest, library } = memberCli(deps);
    // Yarn gives core no TypeScript peer, so core finds the root TypeScript.
    const store = 'node_modules/.store';
    write(`${store}/typescript/package/package.json`, { name: 'typescript', version: '5.9.3' });
    write(`${store}/vite-plus/package/package.json`, { name: 'vite-plus' });
    write(`${store}/vite/package/package.json`, { name: '@voidzero-dev/vite-plus-core' });
    link(`${store}/vite/package`, `${store}/vite-plus/node_modules/vite`);
    link(`${store}/typescript/package`, 'node_modules/typescript');
    link(`${store}/typescript/package`, 'packages/library/node_modules/typescript');
    link(`${store}/vite-plus/package`, 'packages/library/node_modules/vite-plus');

    expect(migrateBeforeInstall(PackageManager.yarn, 'library')).toEqual({
      changed: true,
      warnings: [],
    });
    expect(readJsonFile(manifest)).toEqual({ devDependencies: { typescript: upgraded } });
    expect(readJsonFile(library)).toEqual({
      name: 'library',
      devDependencies: { ...cli, ...deps },
    });
  });

  it('keeps the preview when a tool needs classic TypeScript and none is installed', () => {
    const cli = { 'vite-plus': '^1.11.0' };
    const rootPkg = { devDependencies: { ...cli, typedoc: '0.28.19' } };
    const manifest = write('package.json', rootPkg);
    const pkg = { name: 'library', devDependencies: { ...cli, ...preview } };
    const library = write('packages/library/package.json', pkg);
    const config = write('packages/library/vite.config.ts', nativeConfig);
    write('node_modules/vite-plus/package.json', { name: 'vite-plus', version: '1.11.0' });
    write('node_modules/vite/package.json', {
      name: '@voidzero-dev/vite-plus-core',
      version: '8.4.0',
    });
    installTypeDoc('5.0.x || 5.9.x');

    expect(migrateBeforeInstall(PackageManager.npm, 'library')).toEqual({
      changed: false,
      warnings: [
        expect.stringContaining(
          "Install TypeScript 6 or older and select generator: 'tsc', because typedoc in package.json declares",
        ),
      ],
    });
    expect(readJsonFile(manifest)).toEqual(rootPkg);
    expect(readJsonFile(library)).toEqual(pkg);
    expect(fs.readFileSync(config, 'utf8')).toBe(nativeConfig);
  });

  it("waits for Yarn to switch from Plug'n'Play before choosing the compiler", () => {
    const manifest = write('package.json', { devDependencies: { typescript: '5.9.3' } });
    const pkg = {
      name: 'library',
      devDependencies: { 'vite-plus': '^1.11.0', typescript: '5.9.3', ...preview },
    };
    const library = write('packages/library/package.json', pkg);
    write('packages/library/vite.config.ts', nativeConfig);
    // The old linker resolves a private compiler. Yarn will hoist core on install.
    write('packages/library/node_modules/vite-plus/package.json', { name: 'vite-plus' });
    write('packages/library/node_modules/vite/package.json', {
      name: '@voidzero-dev/vite-plus-core',
    });
    write('packages/library/node_modules/typescript/package.json', {
      name: 'typescript',
      version: '5.9.3',
    });

    expect(
      migrateWith(PackageManager.yarn, { deferUnchecked: true, convertYarnPnp: true }, 'library'),
    ).toEqual({
      changed: false,
      warnings: [],
      deferred: true,
    });
    expect(readJsonFile(library)).toEqual(pkg);
    expect(readJsonFile(manifest)).toEqual({ devDependencies: { typescript: '5.9.3' } });
  });

  it('does not mistake upstream Vite for the core that loads TypeScript', () => {
    write('package.json', { devDependencies: { typescript: '5.9.3' } });
    write('packages/library/package.json', {
      name: 'library',
      devDependencies: { 'vite-plus': '^1.11.0', ...preview },
    });
    write('packages/library/vite.config.ts', nativeConfig);
    write('node_modules/typescript/package.json', { name: 'typescript', version: '5.9.3' });
    write('node_modules/vite-plus/package.json', { name: 'vite-plus', version: '1.11.0' });
    write('node_modules/vite/package.json', { name: 'vite', version: '8.4.0' });

    expect(migrateBeforeInstall(PackageManager.npm, 'library')).toEqual({
      changed: false,
      warnings: [],
      deferred: true,
    });
  });

  it.each([
    ['a classic generator', classicConfig, {}],
    [
      'a dynamic pack array without the preview',
      "export default { pack: ['lib'].map(name => ({ name })) };",
      {},
    ],
    ['a classic generator with an unrelated preview dependency', classicConfig, preview],
  ] as const)('skips %s before npm install', (_, config, deps) => {
    write('package.json', { devDependencies: { typescript: '7.0.2' } });
    write('packages/library/package.json', {
      name: 'library',
      devDependencies: { 'vite-plus': '^1.11.0', ...deps },
    });
    write('packages/library/vite.config.ts', config);

    expect(migrateBeforeInstall(PackageManager.npm, 'library')).toEqual({
      changed: false,
      warnings: [],
    });
  });

  it('ignores the peer range of a standalone tsdown that migration removes', () => {
    const manifest = write('package.json', {
      devDependencies: { tsdown: '0.23.4', typescript: '5.9.3', ...preview },
    });
    write('node_modules/tsdown/package.json', {
      name: 'tsdown',
      version: '0.23.4',
      peerDependencies: { typescript: '^5.0.0 || ^6.0.0 || ~7.0.0' },
    });
    const config = write('vite.config.ts', nativeConfig);

    expect(migrate()).toEqual({ changed: true, warnings: [] });
    expect(readJsonFile(manifest)).toEqual({
      devDependencies: { tsdown: '0.23.4', typescript: upgraded },
    });
    expect(fs.readFileSync(config, 'utf8')).toBe(nativeConfig);
  });

  it('checks the peer range of a tsdown that the package also declares as a peer', () => {
    const manifest = write('package.json', {
      devDependencies: { tsdown: '0.23.4', typescript: '5.9.3', ...preview },
      peerDependencies: { tsdown: '^0.23.0' },
    });
    write('node_modules/tsdown/package.json', {
      name: 'tsdown',
      version: '0.23.4',
      peerDependencies: { typescript: '^5.0.0 || ^6.0.0 || ~7.0.0' },
    });
    const config = write('vite.config.ts', nativeConfig);

    expect(migrate()).toEqual({
      changed: true,
      warnings: [expect.stringContaining('because tsdown in package.json declares')],
    });
    expect(readJsonFile(manifest)).toEqual({
      devDependencies: { tsdown: '0.23.4', typescript: '5.9.3' },
      peerDependencies: { tsdown: '^0.23.0' },
    });
    expect(fs.readFileSync(config, 'utf8')).toBe(classicConfig);
  });

  it('follows the Vite config that a member inherits from the workspace root', () => {
    write('package.json', { devDependencies: { 'vite-plus': '^1.6.0' } });
    write('vite.config.ts', nativeConfig);
    const library = write('packages/library/package.json', {
      name: 'library',
      devDependencies: { typescript: '5.9.3', 'vite-plus': '^1.6.0', ...preview },
    });

    expect(migrate('library')).toEqual({ changed: true, warnings: [] });
    expect(readJsonFile(library)).toEqual({
      name: 'library',
      devDependencies: { typescript: upgraded, 'vite-plus': '^1.6.0' },
    });
  });

  it('upgrades a shared compiler next to a function config that builds no declarations', () => {
    const manifest = write('package.json', {
      devDependencies: { typescript: '6.0.3', ...preview },
    });
    write('packages/library/package.json', { name: 'library' });
    write('packages/library/vite.config.ts', nativeConfig);
    write('packages/app/package.json', { name: 'app' });
    const app =
      "export default defineConfig(({ mode }) => { const dev = mode === 'development'; return { build: { minify: !dev } }; });";
    write('packages/app/vite.config.ts', app);

    expect(migrate('library', 'app')).toEqual({ changed: true, warnings: [] });
    expect(readJsonFile(manifest)).toEqual({ devDependencies: { typescript: upgraded } });
  });

  const appReview = expect.stringMatching(/^Review packages\/app\/vite\.config\.ts\. For native/);
  const dynamicApp = 'export default { pack: { dts: { generator: choice } } };';

  it.each([
    ['a dynamic app config', dynamicApp],
    // The local function selects the classic generator, which TypeScript 7 cannot run.
    [
      'an app config that returns a local defineConfig',
      [
        "const defineConfig = (config) => ({ ...config, pack: { dts: { generator: 'tsc' } } });",
        'export default () => { const dev = false; return defineConfig({ build: { minify: !dev } }); };',
      ].join('\n'),
    ],
  ])('names each config that shares a compiler with %s under review', (_, app) => {
    const pkg = { devDependencies: { typescript: '6.0.3', ...preview } };
    const manifest = write('package.json', pkg);
    write('packages/library/package.json', { name: 'library' });
    const library = write('packages/library/vite.config.ts', nativeConfig);
    write('packages/app/package.json', { name: 'app' });
    write('packages/app/vite.config.ts', app);

    expect(migrate('library', 'app')).toEqual({
      changed: false,
      warnings: [
        appReview,
        expect.stringMatching(
          /^Review packages\/library\/vite\.config\.ts\. It loads the same TypeScript compiler as packages\/app\/vite\.config\.ts/,
        ),
      ],
    });
    expect(fs.readFileSync(manifest, 'utf8')).toBe(JSON.stringify(pkg));
    expect(fs.readFileSync(library, 'utf8')).toBe(nativeConfig);
  });

  // The root config builds the root and an inheriting member with its own compiler.
  // The app config shares the root compiler. By default, it puts that compiler under review.
  function writeSharedRootConfig(isolated: JsonObject, app = dynamicApp) {
    const pkg = { devDependencies: { typescript: '6.0.3', ...preview } };
    const manifest = write('package.json', pkg);
    const config = write('vite.config.ts', nativeConfig);
    write('packages/app/package.json', { name: 'app' });
    write('packages/app/vite.config.ts', app);
    const member = write('packages/isolated/package.json', {
      name: 'isolated',
      devDependencies: { typescript: '6.0.3', 'vite-plus': '^1.6.0' },
      ...isolated,
    });
    return { pkg, manifest, config, member };
  }
  const typescript7Member = { devDependencies: { typescript: upgraded, 'vite-plus': '^1.6.0' } };

  it('reports only the classic rewrite of a shared config that a reviewed compiler loads', () => {
    const { pkg, manifest, config } = writeSharedRootConfig({
      peerDependencies: { typescript: '^5 || ^6' },
    });

    expect(migrate('app', 'isolated')).toEqual({
      changed: true,
      warnings: [
        appReview,
        expect.stringMatching(/^Changed vite\.config\.ts to build declarations with the classic/),
      ],
    });
    expect(fs.readFileSync(manifest, 'utf8')).toBe(JSON.stringify(pkg));
    expect(fs.readFileSync(config, 'utf8')).toBe(classicConfig);
  });

  it.each([
    ['upgrades', {}, true],
    ['already uses it', typescript7Member, false],
  ])(
    'asks for a TypeScript 7 upgrade when another user of the shared config %s',
    (_, isolated, changed) => {
      const { pkg, manifest, config, member } = writeSharedRootConfig(isolated);

      const result = migrate('app', 'isolated');
      expect(result).toEqual({
        changed,
        warnings: [
          appReview,
          `Review vite.config.ts. It loads the TypeScript compiler of package.json, which also builds packages/app/vite.config.ts and needs review, so migration kept @typescript/native-preview. Install typescript@${upgraded} in package.json. Keep generator: 'tsgo', because packages/isolated/package.json builds vite.config.ts with TypeScript 7.`,
        ],
      });
      expect(result.warnings.join('\n')).not.toContain("generator: 'tsc'");
      expect(fs.readFileSync(manifest, 'utf8')).toBe(JSON.stringify(pkg));
      expect(fs.readFileSync(config, 'utf8')).toBe(nativeConfig);
      expect(readJsonFile(member)).toMatchObject(typescript7Member);
    },
  );

  it('keeps a shared config that classic TypeScript and TypeScript 7 both build', () => {
    // The app selects `tsc` with the root compiler, so that compiler keeps TypeScript 6.
    const app = [
      "import { defineConfig } from 'vite-plus';",
      'export default defineConfig(({ mode }) => {',
      "  const dev = mode === 'development';",
      "  return { build: { minify: !dev }, pack: { dts: { generator: 'tsc' } } };",
      '});',
    ].join('\n');
    const { pkg, manifest, config, member } = writeSharedRootConfig(typescript7Member, app);

    expect(migrate('app', 'isolated')).toEqual({
      changed: false,
      warnings: [
        "Review vite.config.ts. packages/isolated/package.json builds it with TypeScript 7, which needs generator: 'tsgo'. The TypeScript compiler of package.json also builds it and must keep classic TypeScript, because packages/app/vite.config.ts selects a declaration generator that needs the classic TypeScript API from the same compiler. Migration kept vite.config.ts and @typescript/native-preview unchanged. Give these packages separate configs, or keep generator: 'tsgo' and set dts.tsgo.moduleUrl to a compatible compiler.",
      ],
    });
    expect(fs.readFileSync(manifest, 'utf8')).toBe(JSON.stringify(pkg));
    expect(fs.readFileSync(config, 'utf8')).toBe(nativeConfig);
    expect(readJsonFile(member)).toMatchObject(typescript7Member);
  });

  it.each([
    [
      'reports a tsconfig without declaration maps',
      { compilerOptions: {} },
      [expect.stringContaining('declarationMap: true in tsconfig.json')],
    ],
    ['accepts inherited declaration maps', { extends: './tsconfig.base.json' }, []],
  ])('%s when declarations use source maps', (_, tsconfig, warnings) => {
    write('package.json', { devDependencies: { typescript: '5.9.3', ...preview } });
    write(
      'vite.config.ts',
      "export default { pack: { sourcemap: true, dts: { generator: 'tsgo', sourcemap: true } } };",
    );
    write('tsconfig.base.json', { compilerOptions: { declarationMap: true } });
    write('tsconfig.json', tsconfig);

    expect(migrate()).toEqual({ changed: true, warnings });
  });

  it.each([
    ['~7.0.2', undefined],
    ['^7.0.0', '7.0.3'],
  ])(
    'warns about explicit tsgo with TypeScript %s without changing the project',
    (typescript, version) => {
      const pkg = { devDependencies: { typescript } };
      const manifest = write('package.json', pkg);
      const config = write('vite.config.ts', nativeConfig);
      if (version) {
        write('node_modules/typescript/package.json', { name: 'typescript', version });
      }

      expect(migrate()).toEqual({
        changed: false,
        warnings: [
          'Review vite.config.ts. The tsgo declaration generator no longer supports TypeScript 7.0. Remove dts.generator to let vp pack select a generator, or install TypeScript 7.1 or later.',
        ],
      });
      expect(readJsonFile(manifest)).toEqual(pkg);
      expect(fs.readFileSync(config, 'utf8')).toBe(nativeConfig);
    },
  );

  it('warns once for a shared tsgo config without deferring an npm install', () => {
    write('package.json', { devDependencies: { typescript: '7.0.2' } });
    write('packages/lib/package.json', { devDependencies: { 'vite-plus': '^1.11.0' } });
    write('vite.config.ts', nativeConfig);

    expect(migrateBeforeInstall(PackageManager.npm, 'lib')).toEqual({
      changed: false,
      warnings: [expect.stringContaining('Review vite.config.ts')],
    });
  });

  it.each(['true', "{ generator: 'tsgo', tsgo: { moduleUrl: url } }", '{ generator: choice }'])(
    'skips the TypeScript 7.0 warning for dts: %s',
    (dts) => {
      write('package.json', { devDependencies: { typescript: '7.0.2' } });
      write('vite.config.ts', `export default { pack: { dts: ${dts} } };`);

      expect(migrate()).toEqual({ changed: false, warnings: [] });
    },
  );

  it.each(['^7.0.0', '7.1.0-beta'])(
    'leaves a project already using typescript@%s alone',
    (typescript) => {
      const pkg = { devDependencies: { typescript, ...preview } };
      const manifest = write('package.json', pkg);
      write('vite.config.ts', nativeConfig);

      expect(migrate()).toEqual({ changed: false, warnings: [] });
      expect(fs.readFileSync(manifest, 'utf8')).toBe(JSON.stringify(pkg));
    },
  );

  function upgradePins(...members: Array<string>) {
    const report = createMigrationReport();
    const dirs = upgradeTypeScriptPrereleasePins(
      { rootDir: root, packages: members.map((name) => ({ name, path: `packages/${name}` })) },
      report,
    );
    return { changed: dirs.length > 0, upgrades: report.dependencyUpgrades };
  }

  describe('TypeScript pins from earlier migrations', () => {
    it('upgrades the prerelease pins that vp migrate wrote in Vite+ 1.10 and 1.11', () => {
      // Migration already removed @typescript/native-preview from these packages.
      const rootManifest = write('package.json', { devDependencies: { typescript: '7.1.0-beta' } });
      const member = write('packages/lib/package.json', {
        dependencies: { typescript: '7.1.1-rc' },
      });

      expect(upgradePins('lib')).toEqual({
        changed: true,
        upgrades: [
          { name: 'typescript', from: '7.1.0-beta', to: upgraded },
          { name: 'typescript (packages/lib)', from: '7.1.1-rc', to: upgraded },
        ],
      });
      expect(readJsonFile(rootManifest)).toEqual({ devDependencies: { typescript: upgraded } });
      expect(readJsonFile(member)).toEqual({ dependencies: { typescript: upgraded } });
    });

    it.each<[string, JsonObject]>([
      ...['^7.1.0-beta', '7.1.0-rc', '7.2.0-beta', '~5.9.3', 'catalog:', upgraded].map(
        (typescript): [string, JsonObject] => [
          `typescript@${typescript}`,
          { devDependencies: { typescript } },
        ],
      ),
      [
        'an override without a pinned direct dependency',
        { devDependencies: { typescript: '~5.9.3' }, overrides: { typescript: '7.1.0-beta' } },
      ],
      ['a TypeScript peer range', { peerDependencies: { typescript: '7.1.0-beta' } }],
    ])('keeps %s', (_, pkg) => {
      const manifest = write('package.json', pkg);

      expect(upgradePins()).toEqual({ changed: false, upgrades: [] });
      expect(fs.readFileSync(manifest, 'utf8')).toBe(JSON.stringify(pkg));
    });

    it('upgrades a root override that pins the same prerelease', () => {
      // npm rejects a root override that differs from the direct dependency.
      const rootManifest = write('package.json', {
        devDependencies: { typescript: '7.1.0-beta' },
        overrides: {
          typescript: '7.1.0-beta',
          example: '1.0.0',
          tool: { typescript: '7.1.0-beta' },
        },
      });
      const member = write('packages/lib/package.json', {
        devDependencies: { typescript: '7.1.1-rc' },
        overrides: { typescript: '7.1.1-rc' },
      });

      expect(upgradePins('lib').changed).toBe(true);
      expect(readJsonFile(rootManifest)).toEqual({
        devDependencies: { typescript: upgraded },
        overrides: { typescript: upgraded, example: '1.0.0', tool: { typescript: '7.1.0-beta' } },
      });
      // npm reads overrides only from the root manifest.
      expect(readJsonFile(member)).toEqual({
        devDependencies: { typescript: upgraded },
        overrides: { typescript: '7.1.1-rc' },
      });
    });

    it('upgrades the root once when the workspace lists it as a member', () => {
      const rootManifest = write('package.json', { devDependencies: { typescript: '7.1.1-rc' } });
      write('packages/lib/package.json', { devDependencies: { typescript: '7.1.0-beta' } });
      const report = createMigrationReport();

      const dirs = upgradeTypeScriptPrereleasePins(
        {
          rootDir: root,
          packages: [
            { name: 'root', path: '.' },
            { name: 'lib', path: 'packages/lib' },
          ],
        },
        report,
      );
      expect(dirs).toEqual([root, path.join(root, 'packages/lib')]);
      expect(report.dependencyUpgrades).toEqual([
        { name: 'typescript', from: '7.1.1-rc', to: upgraded },
        { name: 'typescript (packages/lib)', from: '7.1.0-beta', to: upgraded },
      ]);
      expect(readJsonFile(rootManifest)).toEqual({ devDependencies: { typescript: upgraded } });
    });

    it.each([
      ['a reference to the direct dependency', '$typescript'],
      ['another version', '5.9.3'],
    ])('keeps %s in the root override', (_, override) => {
      const manifest = write('package.json', {
        devDependencies: { typescript: '7.1.0-beta' },
        overrides: { typescript: override },
      });

      expect(upgradePins().changed).toBe(true);
      expect(readJsonFile(manifest)).toEqual({
        devDependencies: { typescript: upgraded },
        overrides: { typescript: override },
      });
    });
  });
});
