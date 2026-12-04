import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { readStaticConfigField } from '../static-config.ts';

vi.mock('vite', () => {
  throw new Error('Static config reads must not import Vite');
});
vi.mock('vitest/config', () => {
  throw new Error('Static config reads must not import Vitest');
});

let dir: string;
let file: string;

beforeEach(() => {
  vi.stubEnv('VP_SKIP_STATIC_CONFIG', undefined);
  dir = mkdtempSync(path.join(tmpdir(), 'vp-static-config-'));
  file = path.join(dir, 'vite.config.ts');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('reads the selected file again after edits and distinguishes absent from invalid fields', () => {
  writeFileSync(path.join(dir, 'vite.config.js'), 'export default { fmt: {} }');
  writeFileSync(file, 'export default { lint: null }');
  expect(readStaticConfigField(file, 'fmt')).toStrictEqual({ value: undefined });
  expect(readStaticConfigField(file, 'lint')).toStrictEqual({ value: null });
  writeFileSync(file, 'export default { fmt: { semi: false } }');
  expect(readStaticConfigField(file, 'fmt')).toEqual({ value: { semi: false } });
});

it('requests runtime resolution for dynamic configs, missing files and the opt-out', () => {
  expect(readStaticConfigField(file, 'lint')).toBeUndefined();
  writeFileSync(file, 'export default { plugins: [plugin()], lint: {} }');
  expect(readStaticConfigField(file, 'lint')).toBeUndefined();
  writeFileSync(file, 'export default { lint: {} }');
  vi.stubEnv('VP_SKIP_STATIC_CONFIG', '1');
  expect(readStaticConfigField(file, 'lint')).toBeUndefined();
});
