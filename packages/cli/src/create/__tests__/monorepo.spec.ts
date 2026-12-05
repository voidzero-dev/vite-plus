import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PackageManager } from '../../types/index.ts';
import { isStringRecord } from '../../utils/json-value.ts';
import { readJsonFile } from '../../utils/json.ts';
import {
  alignMonorepoTypeScriptVersion,
  dropAliasedRuntimeDevDeps,
  prepareLibraryConfig,
} from '../templates/monorepo.ts';

function writePackageJson(directory: string, devDependencies: Record<string, string>): void {
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ private: true, devDependencies }, null, 2),
  );
}

function readDevDependencies(directory: string): Record<string, string> {
  const { devDependencies } = readJsonFile(path.join(directory, 'package.json'));
  if (devDependencies === undefined) {
    return {};
  }
  if (!isStringRecord(devDependencies)) {
    throw new Error('Invalid devDependencies');
  }
  return devDependencies;
}

describe('alignMonorepoTypeScriptVersion', () => {
  let tmpDir: string;
  let appDir: string;
  let libraryDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-monorepo-typescript-'));
    appDir = path.join(tmpDir, 'apps', 'website');
    libraryDir = path.join(tmpDir, 'packages', 'utils');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(libraryDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Regression test for the pnpm single-instance invariant: the app and
  // library templates are updated independently upstream, and when their
  // typescript devDeps resolve to different versions, pnpm materializes two
  // vite-plus/vitest peer instances in the generated workspace.
  it('aligns the app with the library TypeScript range', () => {
    writePackageJson(appDir, { typescript: '~6.0.2', 'vite-plus': 'catalog:' });
    writePackageJson(libraryDir, {
      typescript: '^7.0.2',
      '@types/node': '^26.1.1',
      'vite-plus': 'catalog:',
    });

    alignMonorepoTypeScriptVersion(tmpDir, appDir, libraryDir);

    expect(readDevDependencies(appDir)).toEqual({
      typescript: '^7.0.2',
      'vite-plus': 'catalog:',
    });
  });

  it('leaves the app unchanged when it has no TypeScript dependency', () => {
    writePackageJson(appDir, { 'vite-plus': 'catalog:' });
    writePackageJson(libraryDir, { typescript: '^7.0.2', 'vite-plus': 'catalog:' });

    alignMonorepoTypeScriptVersion(tmpDir, appDir, libraryDir);

    expect(readDevDependencies(appDir).typescript).toBeUndefined();
  });

  it('does nothing when the library has no TypeScript dependency', () => {
    writePackageJson(appDir, { typescript: '~6.0.2', 'vite-plus': 'catalog:' });
    writePackageJson(libraryDir, { 'vite-plus': 'catalog:' });

    alignMonorepoTypeScriptVersion(tmpDir, appDir, libraryDir);

    expect(readDevDependencies(appDir).typescript).toBe('~6.0.2');
  });

  it('removes missing toolchain entries from the active catalog', () => {
    writePackageJson(appDir, { typescript: '~6.0.2', 'vite-plus': 'catalog:' });
    writePackageJson(libraryDir, { 'vite-plus': 'catalog:' });
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      'packages:\n  - apps/*\n\ncatalog:\n  "@types/node": ^24\n  typescript: ^5\n',
    );

    alignMonorepoTypeScriptVersion(tmpDir, appDir, libraryDir);

    expect(fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8')).not.toContain(
      '@types/node',
    );
    expect(fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8')).not.toContain(
      'typescript:',
    );
    expect(readDevDependencies(appDir).typescript).toBe('~6.0.2');
  });

  it('handles a library that has Node types but no TypeScript dependency', () => {
    writePackageJson(appDir, { typescript: '~6.0.2', 'vite-plus': 'catalog:' });
    writePackageJson(libraryDir, {
      '@types/node': '^26.6.5',
      'vite-plus': 'catalog:',
    });
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      'packages:\n  - apps/*\n\ncatalog:\n  "@types/node": ^24\n  typescript: ^5\n',
    );

    alignMonorepoTypeScriptVersion(tmpDir, appDir, libraryDir);

    const workspace = fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8');
    expect(workspace).toContain('@types/node": ^26.6.5');
    expect(workspace).not.toContain('typescript:');
    expect(readDevDependencies(appDir).typescript).toBe('~6.0.2');
    expect(readDevDependencies(libraryDir)['@types/node']).toBe('catalog:');
  });

  it('updates pnpm catalog entries and package references to catalog:', () => {
    writePackageJson(appDir, { typescript: '~6.0.2', 'vite-plus': 'catalog:' });
    writePackageJson(libraryDir, {
      typescript: '^7.0.2',
      '@types/node': '^26.6.5',
      'vite-plus': 'catalog:',
    });
    fs.writeFileSync(
      path.join(tmpDir, 'pnpm-workspace.yaml'),
      'packages:\n  - apps/*\n\ncatalogMode: prefer\n\ncatalog:\n  "@types/node": ^24\n  typescript: ^5\n',
    );

    alignMonorepoTypeScriptVersion(tmpDir, appDir, libraryDir);

    const workspace = fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8');
    expect(workspace).toContain('"@types/node": ^26.6.5');
    expect(workspace).toContain('typescript: ^7.0.2');
    expect(readDevDependencies(appDir).typescript).toBe('catalog:');
    expect(readDevDependencies(libraryDir)).toEqual({
      typescript: 'catalog:',
      '@types/node': 'catalog:',
      'vite-plus': 'catalog:',
    });
  });

  it('updates Yarn catalog entries and package references to catalog:', () => {
    writePackageJson(appDir, { typescript: '~6.0.2', 'vite-plus': 'catalog:' });
    writePackageJson(libraryDir, {
      typescript: '^7.0.2',
      '@types/node': '^26.6.5',
      'vite-plus': 'catalog:',
    });
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\ncatalog:\n  "@types/node": ^24\n  typescript: ^5\n',
    );

    alignMonorepoTypeScriptVersion(tmpDir, appDir, libraryDir, PackageManager.yarn, '4.10.0');

    const workspace = fs.readFileSync(path.join(tmpDir, '.yarnrc.yml'), 'utf8');
    expect(workspace).toContain('"@types/node": ^26.6.5');
    expect(workspace).toContain('typescript: ^7.0.2');
    expect(readDevDependencies(appDir).typescript).toBe('catalog:');
    expect(readDevDependencies(libraryDir)).toEqual({
      typescript: 'catalog:',
      '@types/node': 'catalog:',
      'vite-plus': 'catalog:',
    });
  });

  it('keeps direct ranges for npm and unsupported Yarn versions', () => {
    writePackageJson(appDir, { typescript: '~6.0.2', 'vite-plus': 'latest' });
    writePackageJson(libraryDir, {
      typescript: '^7.0.2',
      '@types/node': '^26.6.5',
      'vite-plus': 'latest',
    });
    fs.writeFileSync(
      path.join(tmpDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\ncatalog:\n  "@types/node": ^24\n  typescript: ^5\n',
    );

    alignMonorepoTypeScriptVersion(tmpDir, appDir, libraryDir, PackageManager.yarn, '4.9.0');

    expect(readDevDependencies(appDir).typescript).toBe('^7.0.2');
    expect(readDevDependencies(libraryDir).typescript).toBe('^7.0.2');
    expect(readDevDependencies(libraryDir)['@types/node']).toBe('^26.6.5');
    expect(fs.readFileSync(path.join(tmpDir, '.yarnrc.yml'), 'utf8')).toContain(
      '@types/node": ^24',
    );

    alignMonorepoTypeScriptVersion(tmpDir, appDir, libraryDir, PackageManager.npm, '12.0.0');
    expect(readDevDependencies(appDir).typescript).toBe('^7.0.2');
    expect(readDevDependencies(libraryDir)['@types/node']).toBe('^26.6.5');
  });

  it('leaves catalogs without a typescript entry untouched', () => {
    writePackageJson(appDir, { typescript: '~6.0.2', 'vite-plus': 'catalog:' });
    writePackageJson(libraryDir, { typescript: '^7.0.2', 'vite-plus': 'catalog:' });
    const workspaceYaml = 'packages:\n  - apps/*\n\ncatalog:\n  vite-plus: 0.2.4\n';
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), workspaceYaml);

    alignMonorepoTypeScriptVersion(tmpDir, appDir, libraryDir);

    expect(fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8')).toBe(workspaceYaml);
  });
});

describe('prepareLibraryConfig', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-monorepo-lint-config-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([false, true])('keeps declarations automatic for a library (nested: %s)', (nested) => {
    const configPath = path.join(tmpDir, 'vite.config.ts');
    fs.writeFileSync(
      configPath,
      `export default defineConfig({
  pack: {
    dts: {
      tsgo: true,
    },
    exports: true,
  },
  lint: {},
  fmt: {},
});`,
    );

    prepareLibraryConfig(tmpDir, nested);

    const content = fs.readFileSync(configPath, 'utf8');
    expect(content).toContain('dts: true');
    expect(content).toContain('exports: true');
    expect(content.includes('lint:')).toBe(!nested);
    expect(content.includes('fmt:')).toBe(!nested);
  });

  it('leaves a template with additional declaration options unchanged', () => {
    const configPath = path.join(tmpDir, 'vite.config.ts');
    const source = 'export default { pack: { dts: { tsgo: true, sourcemap: true } } };';
    fs.writeFileSync(configPath, source);

    prepareLibraryConfig(tmpDir, false);

    expect(fs.readFileSync(configPath, 'utf8')).toBe(source);
  });

  it('removes root-only lint and format options from the nested library config', () => {
    const configPath = path.join(tmpDir, 'vite.config.ts');
    fs.writeFileSync(
      configPath,
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: { exports: true },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {},
});
`,
    );

    prepareLibraryConfig(tmpDir, true);

    const content = fs.readFileSync(configPath, 'utf8');
    expect(content).not.toContain('lint:');
    expect(content).not.toContain('fmt:');
    expect(content).toContain('pack: { exports: true }');
  });

  it('removes the complete nested lint config', () => {
    const configPath = path.join(tmpDir, 'vite.config.ts');
    fs.writeFileSync(
      configPath,
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: { rules: { 'no-console': 'error' } },
});
`,
    );

    prepareLibraryConfig(tmpDir, true);

    expect(fs.readFileSync(configPath, 'utf8')).not.toContain('lint:');
  });
});

describe('dropAliasedRuntimeDevDeps', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-monorepo-strip-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeWebsitePackageJson(devDependencies: Record<string, string>): void {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'website', private: true, devDependencies }, null, 2),
    );
  }

  function readDevDependencies(): Record<string, string> {
    const { devDependencies } = readJsonFile(path.join(tmpDir, 'package.json'));
    if (devDependencies === undefined) {
      return {};
    }
    if (!isStringRecord(devDependencies)) {
      throw new Error('Invalid devDependencies');
    }
    return devDependencies;
  }

  // Regression test for "vp why vite reports the override as ineffective" in a
  // freshly created pnpm monorepo: pnpm only surfaces the pnpm-workspace.yaml
  // `overrides` through a package that directly depends on `vite`/`vitest`, so
  // the aliased (catalog:) devDeps must survive for the override to be
  // observable. Dropping them leaves `vite` resolving to upstream vite instead
  // of @voidzero-dev/vite-plus-core.
  it('keeps aliased vite/vitest for pnpm so the workspace override stays effective', () => {
    writeWebsitePackageJson({
      vite: 'catalog:',
      vitest: 'catalog:',
      'vite-plus': 'catalog:',
      typescript: '~6.0.2',
    });

    dropAliasedRuntimeDevDeps(tmpDir, PackageManager.pnpm);

    const devDependencies = readDevDependencies();
    expect(devDependencies.vite).toBe('catalog:');
    expect(devDependencies.vitest).toBe('catalog:');
    expect(devDependencies['vite-plus']).toBe('catalog:');
  });

  // npm/yarn/bun redirect the transitive/peer `vite` to
  // @voidzero-dev/vite-plus-core via root overrides/resolutions regardless of a
  // direct dependency, so the aliased keys are dead weight and stay dropped.
  for (const packageManager of [PackageManager.npm, PackageManager.yarn, PackageManager.bun]) {
    it(`drops aliased vite/vitest for ${packageManager}`, () => {
      writeWebsitePackageJson({
        vite: 'npm:@voidzero-dev/vite-plus-core@latest',
        vitest: 'npm:@voidzero-dev/vite-plus-test@latest',
        'vite-plus': 'latest',
        typescript: '~6.0.2',
      });

      dropAliasedRuntimeDevDeps(tmpDir, packageManager);

      const devDependencies = readDevDependencies();
      expect(devDependencies.vite).toBeUndefined();
      expect(devDependencies.vitest).toBeUndefined();
      expect(devDependencies['vite-plus']).toBe('latest');
    });
  }
});
