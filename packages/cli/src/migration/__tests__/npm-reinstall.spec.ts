import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readJsonFile } from '../../utils/json.ts';
import { prepareNpmReinstall } from '../npm-reinstall.ts';
import { fixtureObject } from './fixture-json.ts';

const tempDirs: Array<string> = [];

function createTempDir(): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-plus-npm-reinstall-'));
  tempDirs.push(tempDir);
  return tempDir;
}

function writePackage(packagePath: string, name: string): void {
  fs.mkdirSync(packagePath, { recursive: true });
  fs.writeFileSync(path.join(packagePath, 'package.json'), JSON.stringify({ name }));
}

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('prepareNpmReinstall', () => {
  it('prunes every Vite lock entry and stale installations while preserving installed core', () => {
    const rootDir = createTempDir();
    const staleRootVite = path.join(rootDir, 'node_modules', 'vite');
    const staleNestedVite = path.join(rootDir, 'node_modules', 'consumer', 'node_modules', 'vite');
    const coreVite = path.join(rootDir, 'packages', 'app', 'node_modules', 'vite');
    writePackage(staleRootVite, 'vite');
    writePackage(staleNestedVite, 'vite');
    writePackage(coreVite, '@voidzero-dev/vite-plus-core');
    fs.writeFileSync(
      path.join(rootDir, 'package-lock.json'),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { name: 'test' },
          'node_modules/vite': {
            version: '7.3.5',
            resolved: 'https://registry.npmjs.org/vite/-/vite-7.3.5.tgz',
          },
          'node_modules/consumer/node_modules/vite': {
            version: '7.3.5',
            resolved: 'https://registry.npmjs.org/vite/-/vite-7.3.5.tgz',
          },
          'packages/app/node_modules/vite': {
            name: '@voidzero-dev/vite-plus-core',
            version: '0.2.1',
          },
        },
      }),
    );

    expect(
      prepareNpmReinstall(rootDir, [rootDir, path.join(rootDir, 'packages', 'app')]).changed,
    ).toBe(true);

    const lock = readJsonFile(path.join(rootDir, 'package-lock.json'));
    const packages = fixtureObject(lock, 'packages');
    expect(packages['node_modules/vite']).toBeUndefined();
    expect(packages['node_modules/consumer/node_modules/vite']).toBeUndefined();
    expect(packages['packages/app/node_modules/vite']).toBeUndefined();
    expect(fs.existsSync(staleRootVite)).toBe(false);
    expect(fs.existsSync(staleNestedVite)).toBe(false);
    expect(fs.existsSync(coreVite)).toBe(true);
  });

  it('removes a stale workspace-local install when no package-lock exists', () => {
    const rootDir = createTempDir();
    const workspaceDir = path.join(rootDir, 'packages', 'app');
    const staleVite = path.join(workspaceDir, 'node_modules', 'vite');
    writePackage(staleVite, 'vite');

    expect(prepareNpmReinstall(rootDir, [rootDir, workspaceDir]).changed).toBe(true);
    expect(fs.existsSync(staleVite)).toBe(false);
    expect(prepareNpmReinstall(rootDir, [rootDir, workspaceDir]).changed).toBe(false);
  });

  it('restores the moved-aside Vite install when the reinstall fails and deletes it on commit', () => {
    const rootDir = createTempDir();
    const staleVite = path.join(rootDir, 'node_modules', 'vite');
    writePackage(staleVite, 'vite');

    const preparation = prepareNpmReinstall(rootDir);
    expect(preparation.changed).toBe(true);
    expect(fs.existsSync(staleVite)).toBe(false);

    // Install failed: the previously working Vite comes back.
    preparation.restore();
    expect(fs.existsSync(path.join(staleVite, 'package.json'))).toBe(true);

    const secondPreparation = prepareNpmReinstall(rootDir);
    expect(secondPreparation.changed).toBe(true);
    // Install succeeded: the backup is deleted for good.
    secondPreparation.commit();
    expect(fs.existsSync(staleVite)).toBe(false);
    expect(fs.readdirSync(path.join(rootDir, 'node_modules'))).toEqual([]);
  });

  it('moves aside the TypeScript installs of packages whose pin changed', () => {
    const rootDir = createTempDir();
    const libDir = path.join(rootDir, 'packages', 'lib');
    const otherDir = path.join(rootDir, 'packages', 'other');
    const libTypeScript = path.join(libDir, 'node_modules', 'typescript');
    const otherTypeScript = path.join(otherDir, 'node_modules', 'typescript');
    writePackage(libTypeScript, 'typescript');
    writePackage(otherTypeScript, 'typescript');
    fs.writeFileSync(
      path.join(rootDir, 'package-lock.json'),
      JSON.stringify({
        packages: {
          'node_modules/typescript': { version: '7.1.2' },
          'packages/lib/node_modules/typescript': { version: '7.1.0-beta' },
          'packages/other/node_modules/typescript': { version: '5.9.3' },
        },
      }),
    );

    const preparation = prepareNpmReinstall(rootDir, [rootDir, libDir, otherDir], [libDir]);
    expect(preparation.changed).toBe(true);
    expect(fs.existsSync(libTypeScript)).toBe(false);
    // Packages whose pin migration did not change keep their compiler.
    expect(fs.existsSync(otherTypeScript)).toBe(true);
    expect(
      Object.keys(fixtureObject(readJsonFile(path.join(rootDir, 'package-lock.json')), 'packages')),
    ).toEqual(['node_modules/typescript', 'packages/other/node_modules/typescript']);

    preparation.restore();
    expect(fs.existsSync(path.join(libTypeScript, 'package.json'))).toBe(true);
  });

  const vueRule = { overrides: { vitepress: { vite: '^5.4.14' } } };
  it.each([
    { name: 'with the rule for VitePress 1', manifest: vueRule, plugin: '5.2.4', moved: true },
    { name: 'without that rule', manifest: {}, plugin: '5.2.4', moved: false },
    { name: 'when it is an own plugin 6', manifest: vueRule, plugin: '6.1.2', moved: false },
  ])('installs the hoisted Vue plugin again only $name', ({ manifest, plugin, moved }) => {
    const rootDir = createTempDir();
    const pluginInstall = path.join(rootDir, 'node_modules', '@vitejs', 'plugin-vue');
    writePackage(pluginInstall, '@vitejs/plugin-vue');
    fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify(manifest));
    const lockFile = path.join(rootDir, 'package-lock.json');
    const locked = {
      'node_modules/vitepress': { version: '1.6.4' },
      'node_modules/@vitejs/plugin-vue': { version: plugin },
    };
    fs.writeFileSync(lockFile, JSON.stringify({ packages: locked }));

    expect(prepareNpmReinstall(rootDir).changed).toBe(moved);
    expect(fs.existsSync(pluginInstall)).toBe(!moved);
    const packages = fixtureObject(readJsonFile(lockFile), 'packages');
    expect(Object.keys(packages)).toEqual(moved ? ['node_modules/vitepress'] : Object.keys(locked));
  });

  it('restores a Vite install inside a Vue plugin that was moved aside too', () => {
    const rootDir = createTempDir();
    const pluginInstall = path.join(rootDir, 'node_modules', '@vitejs', 'plugin-vue');
    const nestedVite = path.join(pluginInstall, 'node_modules', 'vite');
    writePackage(pluginInstall, '@vitejs/plugin-vue');
    writePackage(nestedVite, 'vite');
    fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify(vueRule));
    fs.writeFileSync(
      path.join(rootDir, 'package-lock.json'),
      JSON.stringify({
        packages: {
          'node_modules/@vitejs/plugin-vue': { version: '5.2.4' },
          'node_modules/@vitejs/plugin-vue/node_modules/vite': { version: '5.4.21' },
        },
      }),
    );

    const preparation = prepareNpmReinstall(rootDir);
    expect(fs.existsSync(pluginInstall)).toBe(false);

    preparation.restore();
    expect(fs.existsSync(path.join(nestedVite, 'package.json'))).toBe(true);
  });

  it('does not throw on a malformed package-lock.json and still prunes install trees', () => {
    const rootDir = createTempDir();
    const workspaceDir = path.join(rootDir, 'packages', 'app');
    const staleVite = path.join(workspaceDir, 'node_modules', 'vite');
    writePackage(staleVite, 'vite');
    // A merge-conflicted / truncated lockfile (e.g. an interrupted prior
    // `npm install`) must not abort the migration with an uncaught SyntaxError.
    fs.writeFileSync(
      path.join(rootDir, 'package-lock.json'),
      '<<<<<<< HEAD\n{ "lockfileVersion": 3 }\n=======\n{}\n>>>>>>> incoming\n',
    );

    expect(() => prepareNpmReinstall(rootDir, [rootDir, workspaceDir])).not.toThrow();
    expect(fs.existsSync(staleVite)).toBe(false);
  });
});
