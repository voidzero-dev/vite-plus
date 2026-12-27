import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { log } from '@voidzero-dev/vite-plus-prompts';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { detectEslintProject, promptEslintMigration } from '../migrator/eslint.ts';
import { promptPrettierMigration } from '../migrator/prettier.ts';

/** `vp create` calls both prompts without the packages of the generated workspace. */
describe('warnings about package-level ESLint and Prettier configs', () => {
  let rootDir: string;
  let warn: MockInstance<typeof log.warn>;

  function write(file: string, value: unknown): void {
    const filePath = path.join(rootDir, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, typeof value === 'string' ? value : JSON.stringify(value));
  }

  async function migrate(): Promise<Array<string>> {
    expect(await promptEslintMigration(rootDir, false)).toBe(false);
    expect(await promptPrettierMigration(rootDir, false)).toBe(false);
    return warn.mock.calls.map(([message]) => message);
  }

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vp-package-warnings-'));
    warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    write('package.json', { devDependencies: { eslint: '^9.0.0', prettier: '^3.0.0' } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it.each([
    ['config files', { name: 'app' }, 'eslint.config.mjs'],
    ['an inline ESLint config', { name: 'app', eslintConfig: { root: true } }, undefined],
  ])('warns when a package of the workspace has %s', async (_, packageJson, eslintConfig) => {
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    write('packages/app/package.json', packageJson);
    write('packages/app/.prettierrc', {});
    if (eslintConfig) {
      write(`packages/app/${eslintConfig}`, 'export default [];\n');
    }
    expect(await migrate()).toEqual([
      expect.stringContaining('Package-level ESLint must be migrated manually'),
      expect.stringContaining('Package-level Prettier must be migrated manually'),
    ]);
  });

  it('does not warn without a package config', async () => {
    expect(await migrate()).toEqual([]);
  });

  it('reports an inline root config as a legacy ESLint config', async () => {
    write('package.json', { devDependencies: { eslint: '^8.0.0' }, eslintConfig: { root: true } });
    expect(detectEslintProject(rootDir).legacyConfigFile).toBe('package.json');
    expect(await migrate()).toEqual([
      expect.stringContaining('Legacy ESLint configuration detected (package.json)'),
    ]);
  });
});
