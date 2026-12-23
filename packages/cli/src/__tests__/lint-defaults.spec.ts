import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadUserConfig } from '../load-user-config.ts';
import {
  PREFER_VITE_PLUS_IMPORTS_RULE,
  VITEST_MATCHER_TYPES_RULE,
} from '../oxlint-plugin-config.ts';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'vp-lint-defaults-'));
  file = path.join(dir, 'vite.config.ts');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('Vite+ lint defaults', () => {
  it('adds only the matcher rule to a minimal static Vite config', async () => {
    writeFileSync(
      file,
      `import { defineConfig } from 'vite-plus';
       export default defineConfig({
         lint: { rules: { eqeqeq: 'error' } },
         fmt: { semi: false },
       });`,
    );
    const result = await loadUserConfig({ configFile: file, fields: ['lint', 'fmt'] });
    expect(result?.config.fmt).toEqual({ semi: false });
    expect(result?.config.lint?.rules).toEqual({
      eqeqeq: 'error',
      [VITEST_MATCHER_TYPES_RULE]: 'error',
    });
    expect(result?.config.lint?.jsPlugins).toHaveLength(1);
  });

  it('uses the plugin alias when adding the matcher rule', async () => {
    writeFileSync(
      file,
      `export default {
         lint: {
           jsPlugins: [{ name: 'vp', specifier: 'vite-plus/oxlint-plugin' }],
           rules: { 'vp/prefer-vite-plus-imports': 'warn' },
           overrides: [{ files: ['*.d.ts'], rules: { 'vp/vitest-matcher-types': 'off' } }],
         },
       }`,
    );
    const result = await loadUserConfig({ configFile: file, fields: ['lint'] });
    expect(result?.config.lint).toEqual({
      jsPlugins: [{ name: 'vp', specifier: 'vite-plus/oxlint-plugin' }],
      rules: { 'vp/prefer-vite-plus-imports': 'warn', 'vp/vitest-matcher-types': 'error' },
      overrides: [{ files: ['*.d.ts'], rules: { 'vp/vitest-matcher-types': 'off' } }],
    });
  });

  it('preserves shared settings without globalizing a file-scoped override', async () => {
    writeFileSync(
      file,
      `export default {
         lint: {
           extends: [{ rules: { '${VITEST_MATCHER_TYPES_RULE}': 'off' } }],
           overrides: [{ files: ['*.ts'], rules: { '${PREFER_VITE_PLUS_IMPORTS_RULE}': 'off' } }],
           rules: { eqeqeq: 'error' },
         },
       }`,
    );
    const result = await loadUserConfig({ configFile: file, fields: ['lint'] });
    expect(result?.config.lint?.rules).toEqual({ eqeqeq: 'error' });
    expect(result?.config.lint?.jsPlugins).toHaveLength(1);
    expect(result?.config.lint?.overrides).toEqual([
      { files: ['*.ts'], rules: { [PREFER_VITE_PLUS_IMPORTS_RULE]: 'off' } },
    ]);
  });

  it('applies the same defaults during real dynamic config evaluation', async () => {
    writeFileSync(file, `export default () => ({ lint: { rules: { eqeqeq: 'error' } } });`);
    const result = await loadUserConfig({
      configFile: file,
      fields: ['lint'],
      skipStaticExtraction: true,
    });
    expect(result?.config.lint?.rules).toEqual({
      eqeqeq: 'error',
      [VITEST_MATCHER_TYPES_RULE]: 'error',
    });
    expect(result?.config.lint?.options).toBeUndefined();
  });

  it('does not invoke rule getters', async () => {
    writeFileSync(file, `export default { lint: { get rules() { throw Error('getter') } } }`);
    const result = await loadUserConfig({
      configFile: file,
      fields: ['lint'],
      skipStaticExtraction: true,
    });
    expect(Object.getOwnPropertyDescriptor(result?.config.lint, 'jsPlugins')).toBeUndefined();
    expect(typeof Object.getOwnPropertyDescriptor(result?.config.lint, 'rules')?.get).toBe(
      'function',
    );
  });

  it('leaves standalone configs alone', async () => {
    const other = path.join(dir, 'other.config.ts');
    writeFileSync(other, `export default { lint: { rules: {} } }`);
    const standalone = await loadUserConfig({ configFile: other, fields: ['lint'] });
    expect(standalone?.config.lint).toEqual({ rules: {} });
  });
});
