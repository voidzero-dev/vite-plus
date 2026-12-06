import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { log } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveViteConfig } from '../../resolve-vite-config.ts';
import type { CreateTemplateEntry } from '../org-manifest.ts';
import { registerLocalTemplate } from '../register-template.ts';

const ENTRY_A: CreateTemplateEntry = {
  name: 'my-generator',
  description: 'A local generator',
  template: './templates/my-generator',
};

const ENTRY_B: CreateTemplateEntry = {
  name: 'other-generator',
  description: 'Another local generator',
  template: './templates/other-generator',
};

describe('registerLocalTemplate', () => {
  let workspaceRoot: string;

  beforeEach(() => {
    // Self-contained workspace in the OS temp dir with a stubbed `vite-plus`
    // so the `import { defineConfig } from 'vite-plus'` lines the helper
    // writes (and that `resolveViteConfig` evaluates) resolve. Using a shared
    // fixture dir inside the repo's real node_modules would race concurrent
    // test runs and leave junk behind on a killed run.
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-register-template-'));
    fs.writeFileSync(path.join(workspaceRoot, 'package.json'), '{"type":"module"}');
    const stubDir = path.join(workspaceRoot, 'node_modules', 'vite-plus');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.writeFileSync(path.join(stubDir, 'package.json'), '{"type":"module","main":"index.js"}');
    fs.writeFileSync(path.join(stubDir, 'index.js'), 'export const defineConfig = (c) => c;\n');
  });

  afterEach(async () => {
    // Vite removes its bundled config asynchronously. Allow transient Windows
    // file locks to clear; persistent cleanup errors still fail the test.
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    vi.restoreAllMocks();
  });

  function writeViteConfig(body: string): void {
    fs.writeFileSync(
      path.join(workspaceRoot, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig(${body});\n`,
    );
  }

  async function readCreate(): Promise<{
    defaultTemplate?: string;
    templates?: Array<CreateTemplateEntry>;
  }> {
    const config = (await resolveViteConfig(workspaceRoot)) as {
      create?: { defaultTemplate?: string; templates?: Array<CreateTemplateEntry> };
    };
    return config.create ?? {};
  }

  // The first Vite config evaluation can cold-start slowly on Windows CI.
  it('creates a vite.config.ts with create.templates when none exists', async () => {
    expect(fs.existsSync(path.join(workspaceRoot, 'vite.config.ts'))).toBe(false);

    await registerLocalTemplate(workspaceRoot, ENTRY_A, true);

    expect(fs.existsSync(path.join(workspaceRoot, 'vite.config.ts'))).toBe(true);
    const create = await readCreate();
    expect(create.defaultTemplate).toBeUndefined();
    expect(create.templates).toEqual([ENTRY_A]);
  }, 15_000);

  it('targets an existing vite.config.mts instead of creating a stray vite.config.ts', async () => {
    // A monorepo whose only config is a .mts (or .cts/.cjs) file must be the
    // registration target. Missing those extensions would create a new
    // vite.config.ts and write to it, leaving the real config untouched.
    fs.writeFileSync(
      path.join(workspaceRoot, 'vite.config.mts'),
      `import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({ create: { defaultTemplate: '@your-org' } });\n`,
    );

    await registerLocalTemplate(workspaceRoot, ENTRY_A, true);

    expect(fs.existsSync(path.join(workspaceRoot, 'vite.config.ts'))).toBe(false);
    const create = await readCreate();
    expect(create.defaultTemplate).toBe('@your-org');
    expect(create.templates).toEqual([ENTRY_A]);
  });

  it('is a no-op when an entry with the same name already exists', async () => {
    writeViteConfig(
      `{ create: { templates: [{ name: '${ENTRY_A.name}', description: 'pre-existing', template: './pre-existing' }] } }`,
    );
    const before = fs.readFileSync(path.join(workspaceRoot, 'vite.config.ts'), 'utf8');

    await registerLocalTemplate(workspaceRoot, ENTRY_A, true);

    const after = fs.readFileSync(path.join(workspaceRoot, 'vite.config.ts'), 'utf8');
    expect(after).toBe(before);
    const create = await readCreate();
    // The pre-existing entry (with its original description) is untouched.
    expect(create.templates).toEqual([
      { name: ENTRY_A.name, description: 'pre-existing', template: './pre-existing' },
    ]);
  });

  it('preserves defaultTemplate and prior templates across appends', async () => {
    writeViteConfig("{ create: { defaultTemplate: '@your-org' } }");

    await registerLocalTemplate(workspaceRoot, ENTRY_A, true);
    await registerLocalTemplate(workspaceRoot, ENTRY_B, true);

    const create = await readCreate();
    expect(create.defaultTemplate).toBe('@your-org');
    expect(create.templates).toEqual([ENTRY_A, ENTRY_B]);
  });

  it('keeps using the shared default and templates after registering a generator', async () => {
    const preset = path.join(workspaceRoot, 'team-templates.mjs');
    fs.writeFileSync(preset, "export const defaultTemplate = 'vite:library', templates = [];\n");
    fs.writeFileSync(
      path.join(workspaceRoot, 'vite.config.ts'),
      "import { defaultTemplate, templates } from './team-templates.mjs';\n" +
        'export default { create: { defaultTemplate, templates: [...templates] } };\n',
    );

    await registerLocalTemplate(workspaceRoot, ENTRY_A, true);
    fs.writeFileSync(
      preset,
      `export const defaultTemplate = 'vite:application', templates = [${JSON.stringify(ENTRY_B)}];\n`,
    );

    const create = await readCreate();
    expect(create.defaultTemplate).toBe('vite:application');
    expect(create.templates).toEqual([ENTRY_B, ENTRY_A]);
  });

  it('registers a generator in a CommonJS vite.config.cjs', async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, 'vite.config.cjs'),
      "const { defineConfig } = require('vite-plus');\n\nmodule.exports = defineConfig({});\n",
    );

    await registerLocalTemplate(workspaceRoot, ENTRY_A, true);

    const create = await readCreate();
    expect(create.templates).toEqual([ENTRY_A]);
  });

  it('does not clobber a pre-existing .vite-plus-create-register.json in the workspace', async () => {
    // The temp file used for the merge must not collide with a user file of a
    // fixed name in the workspace root.
    const sentinel = path.join(workspaceRoot, '.vite-plus-create-register.json');
    fs.writeFileSync(sentinel, '{"keep":true}');

    await registerLocalTemplate(workspaceRoot, ENTRY_A, true);

    expect(fs.existsSync(sentinel)).toBe(true);
    expect(JSON.parse(fs.readFileSync(sentinel, 'utf8'))).toEqual({ keep: true });
  });

  it('aborts without clobbering when the existing config cannot be evaluated', async () => {
    // The config exists with a real create block but fails to evaluate (missing
    // import). Treating that as empty would replace the block with only the new
    // entry, dropping defaultTemplate and prior templates. It must abort.
    const configPath = path.join(workspaceRoot, 'vite.config.ts');
    const original = `import { defineConfig } from 'vite-plus';\nimport 'vite-plus-nonexistent-module-xyz';\n\nexport default defineConfig({ create: { defaultTemplate: '@your-org', templates: [{ name: 'pre', description: 'p', template: './pre' }] } });\n`;
    fs.writeFileSync(configPath, original);

    await expect(registerLocalTemplate(workspaceRoot, ENTRY_A, true)).rejects.toThrow(
      /vite-plus-nonexistent-module-xyz|failed to load/i,
    );
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
  });

  it('preserves unrelated sibling config when adding a create block', async () => {
    writeViteConfig('{ run: { cache: true } }');

    await registerLocalTemplate(workspaceRoot, ENTRY_A, true);

    const config = await resolveViteConfig(workspaceRoot);
    expect(config).toMatchObject({ run: { cache: true }, create: { templates: [ENTRY_A] } });
  });

  it('warns when a same-name entry already points at a different template', async () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
    writeViteConfig(
      `{ create: { templates: [{ name: '${ENTRY_A.name}', description: 'pre', template: './old-path' }] } }`,
    );

    const result = await registerLocalTemplate(workspaceRoot, ENTRY_A, true);

    // Still a no-op, but the stale entry is called out instead of silently
    // shadowing the new generator.
    expect(result).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('./old-path'));
  });

  it('throws on an unsupported config shape instead of writing nothing', async () => {
    // `export default someVar` has no direct config object the registration can
    // edit. Reporting success while writing nothing would silently leave the
    // generator unregistered.
    const configPath = path.join(workspaceRoot, 'vite.config.ts');
    const original = 'const config = { create: { templates: [] } };\n\nexport default config;\n';
    fs.writeFileSync(configPath, original);

    await expect(registerLocalTemplate(workspaceRoot, ENTRY_A, true)).rejects.toThrow(
      /could not safely append/,
    );
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
  });

  it('registers a generator when the config uses a shorthand `create` property', async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, 'vite.config.ts'),
      `import { defineConfig } from 'vite-plus';\n\nconst create = { defaultTemplate: '@your-org' };\n\nexport default defineConfig({ create });\n`,
    );

    await registerLocalTemplate(workspaceRoot, ENTRY_A, true);

    const create = await readCreate();
    expect(create.defaultTemplate).toBe('@your-org');
    expect(create.templates).toEqual([ENTRY_A]);
  });
});
