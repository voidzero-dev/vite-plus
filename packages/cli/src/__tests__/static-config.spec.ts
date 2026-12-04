import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { loadConfigMetadata } from '../load-config-metadata.ts';

const { viteImported } = vi.hoisted(() => ({ viteImported: vi.fn<() => void>() }));
vi.mock('vite', () => {
  viteImported();
  return { loadConfigFromFile: () => ({ config: { lint: { rules: {} } } }) };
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
  expect(await loadConfigMetadata(options)).toStrictEqual({
    path: file,
    config: { lint: null, check: {} },
  });
  writeFileSync(file, 'export default { fmt: { semi: false } }');
  expect(await loadConfigMetadata(options)).toStrictEqual({
    path: file,
    config: { fmt: { semi: false } },
  });
  expect(await loadConfigMetadata({ configFile: file, fields: [] })).toStrictEqual({
    path: file,
    config: {},
  });
  expect(viteImported).not.toHaveBeenCalled();
});

it('uses runtime evaluation when static reads are disabled', async () => {
  vi.stubEnv('VP_SKIP_STATIC_CONFIG', '1');
  writeFileSync(path.join(dir, 'vite.config.ts'), 'export default { lint: {} }');
  expect((await loadConfigMetadata({ cwd: dir, fields: ['lint'] }))?.config).toEqual({
    lint: { rules: {} },
  });
});
