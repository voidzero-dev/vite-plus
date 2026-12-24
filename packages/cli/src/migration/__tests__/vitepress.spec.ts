import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PackageManager } from '../../types/index.ts';
import { readJsonFile } from '../../utils/json.ts';
import { readYamlFile } from '../../utils/yaml.ts';
import { keepVitePress1Vite, onlyVitePress1UsesOldVite } from '../migrator/vitepress.ts';
import { createMigrationReport } from '../report.ts';

const CORE = 'npm:@voidzero-dev/vite-plus-core@latest';
let project: string;

function writeJson(file: string, content: object): void {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), JSON.stringify(content));
}

function installVitePress(version: string): void {
  writeJson('node_modules/vitepress/package.json', { name: 'vitepress', version });
}

beforeEach(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-vitepress-'));
  installVitePress('1.6.4');
});

afterEach(() => {
  fs.rmSync(project, { recursive: true, force: true });
});

describe('keepVitePress1Vite', () => {
  it.each([
    {
      name: 'npm',
      packageManager: PackageManager.npm,
      version: '11.0.0',
      before: { overrides: { vite: CORE } },
      after: { overrides: { vite: CORE, vitepress: { vite: '^5.4.14' } } },
    },
    {
      name: 'npm and an own VitePress pin',
      packageManager: PackageManager.npm,
      version: '11.0.0',
      before: { overrides: { vitepress: '1.6.3' } },
      after: { overrides: { vitepress: { '.': '1.6.3', vite: '^5.4.14' } } },
    },
    {
      name: 'npm and an own pin for some VitePress versions',
      packageManager: PackageManager.npm,
      version: '11.0.0',
      before: { overrides: { 'vitepress@^1': '1.6.3' } },
      after: { overrides: { 'vitepress@^1': { '.': '1.6.3', vite: '^5.4.14' } } },
    },
    {
      name: 'Bun',
      packageManager: PackageManager.bun,
      version: '1.4.0',
      before: { overrides: { vite: CORE } },
      after: { overrides: { vite: CORE, vitepress: { vite: '^5.4.14' } } },
    },
    {
      name: 'pnpm before 10.6.2',
      packageManager: PackageManager.pnpm,
      version: '9.15.4',
      before: { pnpm: { overrides: { 'vite@*': CORE } } },
      after: { pnpm: { overrides: { 'vitepress@1>vite': '^5.4.14', 'vite@*': CORE } } },
    },
  ])('adds one rule with $name', ({ packageManager, version, before, after }) => {
    const dependencies = { devDependencies: { vitepress: '^1.6.4' } };
    writeJson('package.json', { ...dependencies, ...before });
    const run = (dryRun: boolean) =>
      keepVitePress1Vite(project, packageManager, version, undefined, { dryRun });

    expect(run(true)).toBe(true);
    expect(readJsonFile(path.join(project, 'package.json'))).toEqual({
      ...dependencies,
      ...before,
    });
    expect(run(false)).toBe(true);
    expect(readJsonFile(path.join(project, 'package.json'))).toEqual({ ...dependencies, ...after });
    expect(run(true)).toBe(false);
  });

  it('writes to pnpm-workspace.yaml for a workspace package that uses a catalog', () => {
    fs.rmSync(path.join(project, 'node_modules'), { recursive: true });
    writeJson('package.json', {});
    writeJson('docs/package.json', { name: 'docs', devDependencies: { vitepress: 'catalog:' } });
    const workspaceFile = path.join(project, 'pnpm-workspace.yaml');
    fs.writeFileSync(
      workspaceFile,
      "packages: [docs]\ncatalog:\n  vitepress: ^1.6.4\noverrides:\n  vite@*: 'catalog:'\n",
    );
    const packages = [{ name: 'docs', path: 'docs' }];

    expect(keepVitePress1Vite(project, PackageManager.pnpm, '11.0.0', packages)).toBe(true);
    expect(readYamlFile(workspaceFile)).toMatchObject({
      overrides: { 'vite@*': 'catalog:', 'vitepress@1>vite': '^5.4.14' },
    });
    expect(keepVitePress1Vite(project, PackageManager.pnpm, '11.0.0', packages)).toBe(false);
  });

  it.each([
    { installed: '2.0.0-alpha.21', declared: '^2.0.0-alpha.21', changed: false },
    { installed: '2.0.0-alpha.21', declared: 'next', changed: false },
    // The install of another branch
    { installed: '1.6.4', declared: '2.0.0-alpha.21', changed: false },
    { installed: '1.6.4', declared: 'npm:vitepress@2.0.0-alpha.21', changed: false },
    { installed: '2.0.0-alpha.21', declared: '^1.6.4', changed: true },
    { installed: '1.6.4', declared: '>=1', changed: true },
    { installed: '1.6.4', declared: 'latest', changed: true },
  ])('with $declared declared and $installed installed: $changed', (entry) => {
    installVitePress(entry.installed);
    writeJson('package.json', { devDependencies: { vitepress: entry.declared } });

    expect(keepVitePress1Vite(project, PackageManager.npm, '11.0.0', undefined)).toBe(
      entry.changed,
    );
  });

  it('prefers the catalog entry over the install of another branch', () => {
    writeJson('package.json', { devDependencies: { vitepress: 'catalog:' } });
    fs.writeFileSync(
      path.join(project, 'pnpm-workspace.yaml'),
      'catalog:\n  vitepress: 2.0.0-alpha.21\n',
    );

    expect(keepVitePress1Vite(project, PackageManager.pnpm, '11.0.0', undefined)).toBe(false);
  });

  it.each([
    { name: 'a workspace package declares it', app: { devDependencies: '^5.2.1' }, changed: false },
    { name: 'it is a peer dependency', app: { peerDependencies: '^5.2.1' }, changed: false },
    {
      name: 'npm locked 5 for a wide range',
      app: { peerDependencies: '^5.0.0 || ^6.0.0' },
      locked: '5.2.4',
      changed: false,
    },
    {
      name: 'npm locked 6 for a wide range',
      app: { peerDependencies: '^5.0.0 || ^6.0.0' },
      locked: '6.1.2',
      changed: true,
    },
    {
      name: 'the package itself uses 6 and accepts 5 as a peer',
      app: { devDependencies: '^6.0.0', peerDependencies: '^5.0.0 || ^6.0.0' },
      locked: '5.2.4',
      changed: true,
    },
    {
      name: 'Bun is used',
      app: { devDependencies: '^5.2.1' },
      packageManager: PackageManager.bun,
      changed: true,
    },
  ])('keeps Vite 5 next to an own Vue plugin 5, when $name: $changed', (entry) => {
    const { app, locked, changed, packageManager = PackageManager.npm } = entry;
    const plugin = '@vitejs/plugin-vue';
    writeJson('package.json', { devDependencies: { vitepress: '^1.6.4' } });
    writeJson(
      'app/package.json',
      Object.fromEntries(Object.entries(app).map(([field, range]) => [field, { [plugin]: range }])),
    );
    writeJson('package-lock.json', {
      packages: locked ? { [`node_modules/${plugin}`]: { version: locked } } : {},
    });
    const packages = [{ name: 'app', path: 'app' }];
    const report = createMigrationReport();

    expect(keepVitePress1Vite(project, packageManager, '11.0.0', packages, { report })).toBe(
      changed,
    );
    expect(report.warnings.map((text) => text.includes('`@vitejs/plugin-vue` to 6'))).toEqual(
      changed ? [] : [true],
    );
  });

  it.each([
    { packageManager: PackageManager.npm, own: { vitepress: { vite: '^6.4.6' } } },
    { packageManager: PackageManager.npm, own: { 'vitepress@1.6.4': { vite: '^6.4.6' } } },
    { packageManager: PackageManager.yarn, own: { '**/vitepress/vite': '^6.4.6' } },
    { packageManager: PackageManager.yarn, own: { 'vitepress/vite@npm:^5.4.14': '^6.4.6' } },
    { packageManager: PackageManager.pnpm, own: { 'vitepress>vite': '^6.4.6' } },
    { packageManager: PackageManager.pnpm, own: { 'vitepress@>=1>vite': '^6.4.6' } },
  ])('keeps an own rule with $packageManager: $own', ({ packageManager, own }) => {
    writeJson('package.json', {
      devDependencies: { vitepress: '^1.6.4' },
      overrides: own,
      resolutions: own,
      pnpm: { overrides: own },
    });

    const report = createMigrationReport();

    expect(keepVitePress1Vite(project, packageManager, '9.0.0', undefined, { report })).toBe(false);
    expect(report.warnings).toEqual([]);
  });

  it.each([
    { name: 'Yarn', packageManager: PackageManager.yarn, version: '4.12.0', other: '1' },
    { name: 'Bun before 1.4.0', packageManager: PackageManager.bun, version: '1.3.14', other: '1' },
    { name: 'only one of the VitePress versions', packageManager: PackageManager.npm, other: '2' },
  ])('warns and changes nothing with $name', ({ name, packageManager, version, other }) => {
    writeJson('package.json', { devDependencies: { vitepress: '^1.6.4' } });
    writeJson('next/package.json', { name: 'next', devDependencies: { vitepress: other } });
    writeJson('next/node_modules/vitepress/package.json', {
      name: 'vitepress',
      version: `${other}.0.0`,
    });
    const packages = [{ name: 'next', path: 'next' }];
    const report = createMigrationReport();

    expect(keepVitePress1Vite(project, packageManager, version, packages, { report })).toBe(false);
    expect(report.warnings).toEqual([expect.stringContaining(name)]);

    const manualWarnings: Array<string> = [];
    keepVitePress1Vite(project, packageManager, version, packages, {
      dryRun: true,
      manualWarnings,
    });
    expect(manualWarnings).toEqual(report.warnings);
  });
});

describe('onlyVitePress1UsesOldVite', () => {
  const vite = { vite: '^5.4.14' };
  const locked = {
    '': { devDependencies: { vitepress: '^1.6.4' } },
    'node_modules/vite': { version: '5.4.21' },
    'node_modules/vitepress': { version: '1.6.4', dependencies: vite },
    'node_modules/@vitejs/plugin-vue': { version: '5.2.4', peerDependencies: vite },
    'node_modules/unplugin': {
      peerDependencies: { vite: '*' },
      peerDependenciesMeta: { vite: { optional: true } },
    },
  };
  const app = (version: string) => ({
    'packages/app': { devDependencies: { vite: '*', '@vitejs/plugin-react': '*' } },
    'packages/app/node_modules/vite': { version },
    'packages/app/node_modules/@vitejs/plugin-react': { peerDependencies: vite },
  });

  it.each([
    ['only VitePress 1 and its Vue plugin use Vite', true, {}],
    ['an override gives VitePress Vite 6', true, { 'node_modules/vite': { version: '6.4.3' } }],
    ['a workspace package has its own Vite 8', true, app('8.1.0')],
    ['a workspace package has its own Vite 6', false, app('6.4.1')],
    [
      'the project declares Vite 5',
      false,
      { '': { devDependencies: { ...vite, vitepress: '1' } } },
    ],
    ['another package needs it', false, { 'node_modules/astro': { dependencies: vite } }],
    ['only a theme needs VitePress', false, { '': { devDependencies: { theme: '1' } } }],
    [
      'the project lists the Vue plugin',
      false,
      { '': { devDependencies: { vitepress: '1', '@vitejs/plugin-vue': '5' } } },
    ],
    ['the installed Vite is older', false, { 'node_modules/vite': { version: '3.2.11' } }],
    [
      'VitePress is older',
      false,
      { 'node_modules/vitepress': { version: '0.22.4', dependencies: vite } },
    ],
  ])('when %s: %s', (_, expected, packages) => {
    writeJson('package-lock.json', { packages: { ...locked, ...packages } });
    expect(onlyVitePress1UsesOldVite(project, PackageManager.npm)).toBe(expected);
    expect(onlyVitePress1UsesOldVite(project, PackageManager.yarn)).toBe(false);
  });

  it('is false without a lockfile', () => {
    expect(onlyVitePress1UsesOldVite(project, PackageManager.npm)).toBe(false);
  });
});
