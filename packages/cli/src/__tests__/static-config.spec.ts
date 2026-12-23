import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { loadUserConfig } from '../load-user-config.ts';
import { VITEST_MATCHER_TYPES_RULE } from '../oxlint-plugin-config.ts';

const { viteImported } = vi.hoisted(() => ({ viteImported: vi.fn<() => void>() }));
vi.mock('vite', () => {
  viteImported();
  return { loadConfigFromFile: () => ({ config: { lint: { rules: {} } }, dependencies: [] }) };
});
vi.mock('vitest/config', () => {
  throw new Error('Static config reads must not import Vitest');
});

let dir: string;
beforeEach(() => {
  viteImported.mockClear();
  vi.stubEnv('VP_SKIP_STATIC_CONFIG', undefined);
  dir = mkdtempSync(path.join(tmpdir(), 'vp-static-config-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('reads several fields from the selected file without importing Vite', async () => {
  const file = path.join(dir, 'vite.config.ts');
  writeFileSync(path.join(dir, 'vite.config.js'), 'export default { fmt: {} }');
  writeFileSync(
    file,
    "import {defineConfig} from 'vite-plus'; export default defineConfig({ lint: null, check: {}, run: {} })",
  );
  const options = {
    cwd: dir,
    configFile: 'vite.config.ts',
    fields: ['fmt', 'lint', 'check'],
  } as const;
  expect(await loadUserConfig(options)).toStrictEqual({
    path: file,
    dependencies: [file],
    config: { lint: null, check: {} },
  });
  writeFileSync(file, 'export default { fmt: { semi: false } }');
  expect(await loadUserConfig(options)).toStrictEqual({
    path: file,
    dependencies: [file],
    config: { fmt: { semi: false } },
  });
  expect(await loadUserConfig({ configFile: file, fields: [] })).toStrictEqual({
    path: file,
    dependencies: [file],
    config: {},
  });
  writeFileSync(file, "export default { pack: [{ entry: ['index.ts'] }, { format: 'cjs' }] }");
  expect(await loadUserConfig({ configFile: file, fields: ['pack'] })).toStrictEqual({
    path: file,
    dependencies: [file],
    config: { pack: [{ entry: ['index.ts'] }, { format: 'cjs' }] },
  });
  expect(viteImported).not.toHaveBeenCalled();
});

it('skips unrelated imports, plugin factories and dynamic siblings for selected tool fields', async () => {
  const file = path.join(dir, 'vite.config.ts');
  writeFileSync(
    file,
    `
    import './not-built';
    import { defineConfig } from 'vite';
    export default defineConfig({
      plugins: [plugin()],
      lint: getLint(),
      fmt: { semi: false },
      staged: { '*.ts': ['vp check', 'vp fmt'], '*.js': 'vp lint' },
    });
  `,
  );
  const loaded = await loadUserConfig({ cwd: dir, fields: ['run', 'fmt', 'staged', 'fmt'] });
  expect(loaded?.config).toStrictEqual({
    fmt: { semi: false },
    staged: { '*.ts': ['vp check', 'vp fmt'], '*.js': 'vp lint' },
  });
  expect(Object.keys(loaded?.config.staged ?? {})).toEqual(['*.ts', '*.js']);
  expect(loaded?.dependencies).toEqual([file]);
  expect(viteImported).not.toHaveBeenCalled();
});

it('uses runtime evaluation when static reads are disabled', async () => {
  writeFileSync(path.join(dir, 'vite.config.ts'), 'export default { lint: {} }');
  const loaded = await loadUserConfig({ cwd: dir, fields: ['lint'], skipStaticExtraction: true });
  expect(loaded?.config.lint?.rules).toEqual({ [VITEST_MATCHER_TYPES_RULE]: 'error' });
  vi.stubEnv('VP_SKIP_STATIC_CONFIG', '1');
  expect((await loadUserConfig({ cwd: dir, fields: ['lint'] }))?.config.lint?.rules).toEqual({
    [VITEST_MATCHER_TYPES_RULE]: 'error',
  });
});
