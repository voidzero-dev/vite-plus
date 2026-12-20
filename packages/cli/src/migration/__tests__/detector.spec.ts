import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { JsonObject } from '../../utils/json.ts';
import { detectMigrationWarnings } from '../detector.ts';

function writeProject(
  projectPath: string,
  packageJson: JsonObject,
  configFiles: Array<string> = [],
): void {
  fs.mkdirSync(projectPath, { recursive: true });
  fs.writeFileSync(path.join(projectPath, 'package.json'), JSON.stringify(packageJson));
  for (const configFile of configFiles) {
    fs.writeFileSync(path.join(projectPath, configFile), '');
  }
}

describe('detectMigrationWarnings', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-migration-detector-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects matching packages and config file variants', () => {
    writeProject(
      tmpDir,
      {
        devDependencies: { rollup: '^4.0.0', jest: '^30.0.0' },
        dependencies: { rolldown: '^1.0.0' },
      },
      ['rollup.config.mjs', 'rolldown.config.cjs', 'jest.config.json'],
    );

    expect(detectMigrationWarnings(tmpDir)).toEqual([
      'Rollup configuration detected. Rollup is API-compatible with Rolldown and can be migrated first before migrating further to tsdown or Vite. Once migrated to tsdown or Vite, re-run vp migrate.',
      'Rolldown configuration detected. Rolldown can be migrated to tsdown or Vite, and it is recommended to do so. Once migrated, re-run vp migrate.',
      'Jest configuration detected. vp migrate does not convert Jest tests, config, or dependencies. Follow node_modules/vite-plus/docs/guide/migrate-jest.md (online: https://viteplus.dev/guide/migrate-jest; upstream Vitest guide: https://vitest.dev/guide/migration/jest): move jest.config into test in vite.config.ts, rewrite jest.* APIs to vi from vite-plus/test, switch @testing-library/jest-dom setup to @testing-library/jest-dom/vitest, update Jest globals types to vite-plus/test, run scripts through vp test, and remove jest, ts-jest/babel-jest, @types/jest, and jest-environment-* packages.',
    ]);
  });

  it('requires both a dependency and config for build and test tools', () => {
    writeProject(tmpDir, { devDependencies: { rollup: '^4.0.0' } }, ['jest.config.ts']);

    expect(detectMigrationWarnings(tmpDir)).toEqual([]);
  });

  it('detects Jest configuration in package.json', () => {
    writeProject(tmpDir, {
      devDependencies: { jest: '^30.0.0' },
      jest: { testEnvironment: 'node' },
    });

    expect(detectMigrationWarnings(tmpDir)).toEqual([
      'Jest configuration detected. vp migrate does not convert Jest tests, config, or dependencies. Follow node_modules/vite-plus/docs/guide/migrate-jest.md (online: https://viteplus.dev/guide/migrate-jest; upstream Vitest guide: https://vitest.dev/guide/migration/jest): move jest.config into test in vite.config.ts, rewrite jest.* APIs to vi from vite-plus/test, switch @testing-library/jest-dom setup to @testing-library/jest-dom/vitest, update Jest globals types to vite-plus/test, run scripts through vp test, and remove jest, ts-jest/babel-jest, @types/jest, and jest-environment-* packages.',
    ]);
  });

  it('detects matching packages and configs in workspace packages', () => {
    writeProject(path.join(tmpDir, 'packages/app'), { dependencies: { jest: '^30.0.0' } }, [
      'jest.config.ts',
    ]);

    expect(detectMigrationWarnings(tmpDir, [{ name: 'app', path: 'packages/app' }])).toEqual([
      'Jest configuration detected. vp migrate does not convert Jest tests, config, or dependencies. Follow node_modules/vite-plus/docs/guide/migrate-jest.md (online: https://viteplus.dev/guide/migrate-jest; upstream Vitest guide: https://vitest.dev/guide/migration/jest): move jest.config into test in vite.config.ts, rewrite jest.* APIs to vi from vite-plus/test, switch @testing-library/jest-dom setup to @testing-library/jest-dom/vitest, update Jest globals types to vite-plus/test, run scripts through vp test, and remove jest, ts-jest/babel-jest, @types/jest, and jest-environment-* packages.',
    ]);
  });

  it('detects workspace configs with dependencies declared at the root', () => {
    writeProject(tmpDir, { devDependencies: { jest: '^30.0.0' } });
    writeProject(path.join(tmpDir, 'packages/app'), {}, ['jest.config.js']);

    expect(detectMigrationWarnings(tmpDir, [{ name: 'app', path: 'packages/app' }])).toEqual([
      'Jest configuration detected. vp migrate does not convert Jest tests, config, or dependencies. Follow node_modules/vite-plus/docs/guide/migrate-jest.md (online: https://viteplus.dev/guide/migrate-jest; upstream Vitest guide: https://vitest.dev/guide/migration/jest): move jest.config into test in vite.config.ts, rewrite jest.* APIs to vi from vite-plus/test, switch @testing-library/jest-dom setup to @testing-library/jest-dom/vitest, update Jest globals types to vite-plus/test, run scripts through vp test, and remove jest, ts-jest/babel-jest, @types/jest, and jest-environment-* packages.',
    ]);
  });

  describe('Jest custom matcher types', () => {
    it('points namespace and expect.extend users to the Vitest 5 matcher declaration', () => {
      writeProject(tmpDir, { devDependencies: { jest: '^29.7.0' } });
      fs.mkdirSync(path.join(tmpDir, 'test'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'test/matchers.d.ts'),
        `declare namespace jest {\n  interface Matchers<R, T> {\n    toBePositive(): R\n  }\n}\n`,
      );
      fs.writeFileSync(
        path.join(tmpDir, 'test/setup.ts'),
        `expect.extend({ toBePositive(received: number) { return { pass: received > 0, message: () => '' } } });\n`,
      );

      const warnings = detectMigrationWarnings(tmpDir);
      const review = warnings.find((warning) => warning.includes('REVIEW [jest-matcher-types]'));
      expect(review).toBeDefined();
      expect(review).toContain('test/matchers.d.ts (declare namespace jest)');
      expect(review).toContain('test/setup.ts (expect.extend)');
      expect(review).toContain(
        'interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>',
      );
      expect(review).toContain(
        'Return R for synchronous matchers and Promise<void> for asynchronous matchers',
      );
      expect(review).toContain('Avoid Assertion<T> extends CustomMatchers<T>');
      expect(review).toContain(
        'Local guide: node_modules/vite-plus/docs/guide/migrate-jest.md#custom-matchers-and-testing-library-jest-dom',
      );
    });

    it.each([false, true])(
      'reports each matcher once relative to the workspace root (root also uses Jest: %s)',
      (rootUsesJest) => {
        const dependencies = { devDependencies: { jest: '^29.7.0' } };
        writeProject(tmpDir, rootUsesJest ? dependencies : {});
        const packages = [
          { name: 'app', path: 'packages/app' },
          { name: 'lib', path: 'packages/lib' },
        ];
        for (const pkg of packages) {
          const dir = path.join(tmpDir, pkg.path);
          writeProject(dir, dependencies);
          fs.mkdirSync(path.join(dir, 'test'));
          fs.writeFileSync(path.join(dir, 'test/setup.ts'), 'expect.extend({});');
        }

        const warnings = detectMigrationWarnings(tmpDir, packages);
        expect(warnings).toHaveLength(1);
        expect(warnings[0].split('\n').filter((line) => line.includes('(expect.extend)'))).toEqual([
          '  packages/app/test/setup.ts (expect.extend)',
          '  packages/lib/test/setup.ts (expect.extend)',
        ]);
      },
    );

    it('skips dependencies and projects without Jest custom matchers', () => {
      writeProject(tmpDir, { devDependencies: { jest: '^29.7.0' } });
      fs.mkdirSync(path.join(tmpDir, 'node_modules/some-package'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'node_modules/some-package/types.d.ts'),
        'declare namespace jest { interface Matchers<R, T> { custom(): R } }',
      );
      expect(detectMigrationWarnings(tmpDir)).toEqual([]);

      fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({}));
      fs.mkdirSync(path.join(tmpDir, 'test'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'test/setup.ts'),
        'expect.extend({ custom() { return { pass: true, message: () => "" } } });',
      );
      expect(detectMigrationWarnings(tmpDir)).toEqual([]);
    });
  });

  describe('Turborepo', () => {
    const warning =
      'Turborepo detected. Task orchestration and caching were not migrated. vp run does not read Turborepo configuration. See https://viteplus.dev/guide/run and https://viteplus.dev/guide/cache.';

    describe.each(['.', 'packages/app'])('in %s', (packagePath) => {
      const packages = [{ name: 'app', path: 'packages/app' }];

      it.each(['turbo.json', 'turbo.jsonc'])(
        'detects %s without a turbo dependency',
        (configFile) => {
          writeProject(tmpDir, {});
          writeProject(path.join(tmpDir, packagePath), {}, [configFile]);

          expect(detectMigrationWarnings(tmpDir, packages)).toEqual([warning]);
        },
      );

      it.each(['dependencies', 'devDependencies', 'optionalDependencies'])(
        'detects a turbo dependency in %s without a config file',
        (field) => {
          writeProject(tmpDir, {});
          writeProject(path.join(tmpDir, packagePath), { [field]: { turbo: '^2.0.0' } });

          expect(detectMigrationWarnings(tmpDir, packages)).toEqual([warning]);
        },
      );
    });

    it('warns once when the root and multiple packages use Turborepo', () => {
      writeProject(tmpDir, { devDependencies: { turbo: '^2.0.0' } }, ['turbo.json']);
      writeProject(path.join(tmpDir, 'packages/app'), {}, ['turbo.json']);
      writeProject(path.join(tmpDir, 'packages/lib'), { dependencies: { turbo: '^2.0.0' } }, [
        'turbo.jsonc',
      ]);

      expect(
        detectMigrationWarnings(tmpDir, [
          { name: 'app', path: 'packages/app' },
          { name: 'lib', path: 'packages/lib' },
        ]),
      ).toEqual([warning]);
    });

    it('does not warn for related packages without turbo or its config', () => {
      writeProject(tmpDir, { devDependencies: { 'eslint-config-turbo': '^2.0.0' } });
      writeProject(path.join(tmpDir, 'packages/app'), {
        devDependencies: { 'eslint-plugin-turbo': '^2.0.0' },
      });

      expect(detectMigrationWarnings(tmpDir, [{ name: 'app', path: 'packages/app' }])).toEqual([]);
    });
  });
});
