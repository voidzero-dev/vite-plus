import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getConfiguredDefaultTemplate } from '../org-resolve.ts';

describe('getConfiguredDefaultTemplate', () => {
  let repoRoot: string;

  beforeEach(() => {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-org-resolve-'));
  });

  afterEach(async () => {
    // Vite removes its bundled config asynchronously, so Windows can still lock the file here.
    await rm(repoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function writeMonorepoConfig(defaultTemplate: string): void {
    fs.writeFileSync(path.join(repoRoot, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
    // Plain object export instead of `defineConfig` — the test only
    // needs the shape to be readable, and dropping the `vite-plus`
    // import avoids noisy module-not-found warnings from vite's loader.
    fs.writeFileSync(
      path.join(repoRoot, 'vite.config.ts'),
      `export default { create: { defaultTemplate: '${defaultTemplate}' } };\n`,
    );
    fs.writeFileSync(path.join(repoRoot, 'package.json'), '{"name":"fixture"}');
  }

  it('reads the defaultTemplate from the workspace root when invoked at the root', async () => {
    writeMonorepoConfig('@your-org');
    expect(await getConfiguredDefaultTemplate(repoRoot)).toBe('@your-org');
  });

  it('reads the declared default template without running plugin config hooks', async () => {
    fs.writeFileSync(
      path.join(repoRoot, 'vite.config.mjs'),
      `export default () => ({
        create: { defaultTemplate: '@your-org' },
        plugins: [{ name: 'unexpected', config() { throw new Error('unexpected config hook'); } }],
      });`,
    );
    expect(await getConfiguredDefaultTemplate(repoRoot)).toBe('@your-org');
  });

  it('walks up from a workspace subdirectory to find the root config', async () => {
    writeMonorepoConfig('@your-org');
    const deep = path.join(repoRoot, 'apps', 'web', 'src');
    fs.mkdirSync(deep, { recursive: true });
    expect(await getConfiguredDefaultTemplate(deep)).toBe('@your-org');
  });

  it('returns undefined when no vite.config exists anywhere up the tree', async () => {
    const deep = path.join(repoRoot, 'nested');
    fs.mkdirSync(deep, { recursive: true });
    expect(await getConfiguredDefaultTemplate(deep)).toBeUndefined();
  });

  it('returns undefined when vite.config has no create.defaultTemplate', async () => {
    fs.writeFileSync(path.join(repoRoot, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
    fs.writeFileSync(path.join(repoRoot, 'vite.config.ts'), 'export default {};\n');
    fs.writeFileSync(path.join(repoRoot, 'package.json'), '{"name":"fixture"}');
    expect(await getConfiguredDefaultTemplate(repoRoot)).toBeUndefined();
  });
});
