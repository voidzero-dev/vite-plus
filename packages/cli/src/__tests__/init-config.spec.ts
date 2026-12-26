import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';
import { vi } from 'vitest';

import { applyToolInitConfigToViteConfig, inspectInitCommand } from '../init-config.ts';

const tempDirs: Array<string> = [];
const originalVpCliBin = process.env.VP_CLI_BIN;

function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-init-config-'));
  tempDirs.push(dir);
  // oxfmt auto-discovers vite.config.ts and needs to resolve imports
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const stubDir = path.join(dir, 'node_modules', 'vite-plus');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(stubDir, 'package.json'), '{"type":"module","main":"index.js"}');
  fs.writeFileSync(path.join(stubDir, 'index.js'), 'export const defineConfig = c => c;\n');
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (originalVpCliBin === undefined) {
    delete process.env.VP_CLI_BIN;
  } else {
    process.env.VP_CLI_BIN = originalVpCliBin;
  }
  vi.clearAllMocks();
});

describe('applyToolInitConfigToViteConfig', () => {
  it('returns false for non-init command invocations', async () => {
    const projectPath = createTempDir();
    await expect(
      applyToolInitConfigToViteConfig(inspectInitCommand('lint', ['src/index.ts'], projectPath)),
    ).resolves.toEqual({ handled: false });
  });

  it('creates vite.config.ts and writes lint config with options for vp lint --init', async () => {
    const projectPath = createTempDir();
    const existing = path.join(projectPath, '.vite-plus-lint-init.oxlintrc.json');
    fs.writeFileSync(existing, 'preserve me');
    const inspection = inspectInitCommand('lint', ['--init'], projectPath);
    fs.writeFileSync(
      path.join(projectPath, '.oxlintrc.json'),
      JSON.stringify(
        {
          rules: {
            eqeqeq: 'warn',
          },
        },
        null,
        2,
      ),
    );

    const result = await applyToolInitConfigToViteConfig(inspection);
    expect(result.handled).toBe(true);
    expect(result.action).toBe('added');
    expect(fs.readFileSync(existing, 'utf8')).toBe('preserve me');

    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    expect(fs.existsSync(viteConfigPath)).toBe(true);
    const content = fs.readFileSync(viteConfigPath, 'utf8');
    expect(content).toContain('import { defineConfig } from');
    expect(content).toContain('vite-plus');
    expect(content).toContain('jsPlugins');
    expect(content).toContain('vite-plus/oxlint-plugin');
    expect(content).toContain('prefer-vite-plus-imports');
    expect(content).toContain('typeAware');
    expect(content).toContain('typeCheck');
    expect(fs.existsSync(path.join(projectPath, '.oxlintrc.json'))).toBe(false);
  });

  it('auto-fixes tsconfig baseUrl before writing type-aware lint defaults', async () => {
    const projectPath = createTempDir();
    const fixerPath = path.join(projectPath, 'fix-baseurl.mjs');
    fs.writeFileSync(
      fixerPath,
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const tsconfigPath = path.join(process.cwd(), 'tsconfig.json');
const text = fs.readFileSync(tsconfigPath, 'utf8');
fs.writeFileSync(tsconfigPath, text.replace(/\\n\\s*"baseUrl": "\\.",?/, ''));
`,
    );
    fs.chmodSync(fixerPath, 0o755);
    process.env.VP_CLI_BIN = fixerPath;
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.json'),
      `{
  "compilerOptions": {
    // comments require JSONC parsing
    "moduleResolution": "bundler",
    "baseUrl": ".",
    "paths": { "@/*": ["./src/*"] }
  }
}
`,
    );

    const inspection = inspectInitCommand('lint', ['--init'], projectPath);
    fs.writeFileSync(path.join(projectPath, '.oxlintrc.json'), '{}');
    const result = await applyToolInitConfigToViteConfig(inspection);
    expect(result.handled).toBe(true);
    expect(result.action).toBe('added');

    const viteConfig = fs.readFileSync(path.join(projectPath, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain('typeAware');
    expect(viteConfig).toContain('typeCheck');
    const tsconfig = fs.readFileSync(path.join(projectPath, 'tsconfig.json'), 'utf8');
    expect(tsconfig).not.toContain('"baseUrl"');
  });

  it('preserves a replacement .oxlintrc.json created while fixing baseUrl', async () => {
    const projectPath = createTempDir();
    const fixerPath = path.join(projectPath, 'fix-baseurl.mjs');
    fs.writeFileSync(
      fixerPath,
      `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync('tsconfig.json', '{}');
fs.writeFileSync('.oxlintrc.json', '{"rules":{"no-console":"error"}}', { flag: 'wx' });
`,
      { mode: 0o755 },
    );
    process.env.VP_CLI_BIN = fixerPath;
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.json'),
      '{"compilerOptions":{"baseUrl":"."}}',
    );

    const inspection = inspectInitCommand('lint', ['--init'], projectPath);
    const configPath = path.join(projectPath, '.oxlintrc.json');
    fs.writeFileSync(configPath, '{}');

    await expect(applyToolInitConfigToViteConfig(inspection)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{"rules":{"no-console":"error"}}');
  });

  it('ignores generated lint init defaults and still writes lint with options', async () => {
    const projectPath = createTempDir();
    const inspection = inspectInitCommand('lint', ['--init'], projectPath);
    fs.writeFileSync(
      path.join(projectPath, '.oxlintrc.json'),
      JSON.stringify(
        {
          plugins: null,
          categories: {},
          rules: {},
          settings: {
            'jsx-a11y': {
              polymorphicPropName: null,
              components: {},
              attributes: {},
            },
            next: {
              rootDir: [],
            },
            react: {
              formComponents: [],
              linkComponents: [],
              version: null,
              componentWrapperFunctions: [],
            },
            jsdoc: {
              ignorePrivate: false,
              ignoreInternal: false,
              ignoreReplacesDocs: true,
              overrideReplacesDocs: true,
              augmentsExtendsReplacesDocs: false,
              implementsReplacesDocs: false,
              exemptDestructuredRootsFromChecks: false,
              tagNamePreference: {},
            },
            vitest: {
              typecheck: false,
            },
          },
          env: {
            builtin: true,
          },
          globals: {},
          ignorePatterns: [],
        },
        null,
        2,
      ),
    );

    const result = await applyToolInitConfigToViteConfig(inspection);
    expect(result.handled).toBe(true);
    expect(result.action).toBe('added');

    const content = fs.readFileSync(path.join(projectPath, 'vite.config.ts'), 'utf8');
    expect(content).toContain('vite-plus/oxlint-plugin');
    expect(content).toContain('prefer-vite-plus-imports');
    expect(content).toContain('typeAware');
    expect(content).toContain('typeCheck');
    expect(content).not.toContain('jsx-a11y');
    expect(content).not.toContain('ignorePatterns');
  });

  it('inlines fmt migrate output into existing vite config', async () => {
    const projectPath = createTempDir();
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    fs.writeFileSync(
      viteConfigPath,
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [],
});
`,
    );
    const inspection = inspectInitCommand('fmt', ['--migrate=prettier'], projectPath);
    fs.writeFileSync(path.join(projectPath, '.oxfmtrc.json'), '{\n  "semi": true\n}\n');

    const result = await applyToolInitConfigToViteConfig(inspection);
    expect(result.handled).toBe(true);
    expect(result.action).toBe('added');

    const content = fs.readFileSync(viteConfigPath, 'utf8');
    expect(content).toContain('fmt:');
    expect(content).toContain('semi');
    expect(fs.existsSync(path.join(projectPath, '.oxfmtrc.json'))).toBe(false);
  });

  it('treats format as a fmt init alias when merging generated config', async () => {
    const projectPath = createTempDir();
    const inspection = inspectInitCommand('format', ['--init'], projectPath);
    fs.writeFileSync(path.join(projectPath, '.oxfmtrc.json'), '{\n  "semi": true\n}\n');

    const result = await applyToolInitConfigToViteConfig(inspection);
    expect(result.handled).toBe(true);
    expect(result.action).toBe('added');

    const content = fs.readFileSync(path.join(projectPath, 'vite.config.ts'), 'utf8');
    expect(content).toContain('fmt:');
    expect(content).toContain('semi');
    expect(fs.existsSync(path.join(projectPath, '.oxfmtrc.json'))).toBe(false);
  });

  it('leaves existing lint files alone when the tool exits successfully without generating a config', async () => {
    const projectPath = createTempDir();
    const configPath = path.join(projectPath, '.oxlintrc.json');
    const existing = '{"rules":{"no-console":"error"}}';
    fs.writeFileSync(configPath, existing);

    const inspection = inspectInitCommand('lint', ['--init', '--help'], projectPath);
    const result = await applyToolInitConfigToViteConfig(inspection);
    expect(result.action).toBe('no-generated-config');

    expect(fs.readFileSync(configPath, 'utf8')).toBe(existing);
    expect(fs.existsSync(path.join(projectPath, 'vite.config.ts'))).toBe(false);
  });

  it('merges only the newly generated fmt config when --config points to an existing file', async () => {
    const projectPath = createTempDir();
    const customConfigPath = path.join(projectPath, 'custom-oxfmt.json');
    const existing = '{"tabWidth":4}';
    fs.writeFileSync(customConfigPath, existing);
    const inspection = inspectInitCommand(
      'fmt',
      ['--init', '--config', 'custom-oxfmt.json'],
      projectPath,
    );
    fs.writeFileSync(path.join(projectPath, '.oxfmtrc.json'), '{"semi":true}');

    const result = await applyToolInitConfigToViteConfig(inspection);
    expect(result.handled).toBe(true);
    expect(result.action).toBe('added');

    const content = fs.readFileSync(path.join(projectPath, 'vite.config.ts'), 'utf8');
    expect(content).toContain('fmt:');
    expect(content).toContain('semi');
    expect(content).not.toContain('tabWidth');
    expect(fs.readFileSync(customConfigPath, 'utf8')).toBe(existing);
    expect(fs.existsSync(path.join(projectPath, '.oxfmtrc.json'))).toBe(false);
  });

  it('removes generated file when key already exists', async () => {
    const projectPath = createTempDir();
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    const existing = `import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: {
    rules: {},
  },
});
`;
    const inspection = inspectInitCommand('lint', ['--init'], projectPath);
    fs.writeFileSync(viteConfigPath, existing);
    fs.writeFileSync(
      path.join(projectPath, '.oxlintrc.json'),
      '{\n  "rules": { "no-console": "warn" }\n}\n',
    );

    const result = await applyToolInitConfigToViteConfig(inspection);
    expect(result.handled).toBe(true);
    expect(result.action).toBe('skipped-existing');
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(existing);
    expect(fs.existsSync(path.join(projectPath, '.oxlintrc.json'))).toBe(false);
  });

  it('detects existing init key before running native init', () => {
    const projectPath = createTempDir();
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    fs.writeFileSync(
      viteConfigPath,
      `import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
});
`,
    );
    const inspection = inspectInitCommand('fmt', ['--init'], projectPath);
    expect(inspection).toMatchObject({
      handled: true,
      configKey: 'fmt',
      viteConfigPathWithExistingKey: viteConfigPath,
    });
  });

  it.each([
    ['fmt', '.oxfmtrc.json'],
    ['lint', '.oxlintrc.json'],
  ])('adds no default %s config next to a spread', async (command, file) => {
    const projectPath = createTempDir();
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    const viteConfig = `import { defineConfig } from 'vite-plus';\nimport shared from '@app/config';\n\nexport default defineConfig(() => ({ ...shared }));\n`;
    fs.writeFileSync(viteConfigPath, viteConfig);
    const inspection = inspectInitCommand(command, ['--init'], projectPath);
    fs.writeFileSync(path.join(projectPath, file), '{}');

    expect(await applyToolInitConfigToViteConfig(inspection)).toEqual({
      handled: true,
      action: 'skipped-conflict',
      configKey: command,
      viteConfigPath,
    });

    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(viteConfig);
    expect(fs.existsSync(path.join(projectPath, file))).toBe(false);
  });

  it.each([
    ['export default createConfig();\n', 'skipped-conflict'],
    ['export default mergeConfig(config, { base: "/" });\n', 'skipped-conflict'],
    [
      'const config = defineConfig({});\nexport default mergeConfig(config, ci);\n',
      'skipped-conflict',
    ],
    [
      'const config = defineConfig({ fmt: {} });\nexport default mergeConfig(config, ci);\n',
      'skipped-existing',
    ],
    ['const config = { fmt: {} };\nexport default defineConfig(config);\n', 'skipped-existing'],
    [
      'const config = { base: "/" } as const;\nexport default defineConfig(config);\n',
      'skipped-conflict',
    ],
  ])('does not fail for a config that it cannot edit: %s', async (viteConfig, action) => {
    const projectPath = createTempDir();
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    fs.writeFileSync(viteConfigPath, viteConfig);
    const inspection = inspectInitCommand('fmt', ['--init'], projectPath);
    const hasKey = action === 'skipped-existing';
    expect(inspection).toMatchObject({
      viteConfigPathWithExistingKey: hasKey ? viteConfigPath : undefined,
    });
    fs.writeFileSync(path.join(projectPath, '.oxfmtrc.json'), '{}');

    expect(await applyToolInitConfigToViteConfig(inspection)).toMatchObject({ action });

    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(viteConfig);
    expect(fs.existsSync(path.join(projectPath, '.oxfmtrc.json'))).toBe(false);
  });

  it.each([
    ["import type { UserConfig } from 'vite';\n", 'UserConfig', false],
    ["import type { UserConfig } from 'vite-plus';\n", 'UserConfig', true],
    [
      "import type { UserConfig } from 'vite';\nimport type {} from 'vite-plus';\n",
      'UserConfig',
      true,
    ],
    ["import type { UserConfig } from 'vite-plus';\n", "Pick<UserConfig, 'server'>", false],
  ])('keeps the types of a config correct: %s%s', async (imports, type, isAdded) => {
    const projectPath = createTempDir();
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    const viteConfig = `${imports}\nconst config: ${type} = { server: { port: 3333 } };\nexport default config;\n`;
    fs.writeFileSync(viteConfigPath, viteConfig);
    const inspection = inspectInitCommand('lint', ['--init'], projectPath);
    fs.writeFileSync(path.join(projectPath, '.oxlintrc.json'), '{}');

    const result = await applyToolInitConfigToViteConfig(inspection);

    expect(result.action === 'added').toBe(isAdded);
    expect(fs.readFileSync(viteConfigPath, 'utf8') !== viteConfig).toBe(isAdded);
    expect(fs.existsSync(path.join(projectPath, '.oxlintrc.json'))).toBe(false);
    // `vite-plus` adds its blocks to the types of `vite`, as in `define-config.ts`.
    const viteTypes = path.join(projectPath, 'node_modules/vite/index.d.ts');
    fs.mkdirSync(path.dirname(viteTypes));
    fs.writeFileSync(viteTypes, 'export interface UserConfig { server?: { port?: number } }\n');
    fs.writeFileSync(
      path.join(projectPath, 'node_modules/vite-plus/index.d.ts'),
      "import type {} from 'vite';\ndeclare module 'vite' { interface UserConfig { lint?: object } }\nexport * from 'vite';\n",
    );
    const compiler = fileURLToPath(
      new URL('bin/tsc', import.meta.resolve('typescript/package.json')),
    );
    const args = ['--noEmit', '--module', 'esnext', '--moduleResolution', 'bundler', '--types', ''];
    const check = spawnSync(process.execPath, [compiler, ...args, viteConfigPath], {
      cwd: projectPath,
      encoding: 'utf8',
    });
    expect(check.stdout).toBe('');
    expect(check.status).toBe(0);
  });

  it.each([
    [
      'awaits a Promise',
      "const config = Promise.resolve({ base: '/app/', server: { port: 3333 } });\nexport default async () => { return config; };\n",
    ],
    [
      'spreads an object',
      "const config = { base: '/app/', server: { port: 3333 } };\nexport default () => { return config; };\n",
    ],
  ])('keeps the settings of a returned variable: %s', async (_name, viteConfig) => {
    const projectPath = createTempDir();
    const viteConfigPath = path.join(projectPath, 'vite.config.mjs');
    fs.writeFileSync(viteConfigPath, viteConfig);
    const inspection = inspectInitCommand('fmt', ['--migrate=prettier'], projectPath);
    fs.writeFileSync(path.join(projectPath, '.oxfmtrc.json'), '{ "semi": false }');

    await applyToolInitConfigToViteConfig(inspection);

    const config: { default: () => Promise<object> } = await import(
      pathToFileURL(viteConfigPath).href
    );
    expect(await config.default()).toEqual({
      base: '/app/',
      server: { port: 3333 },
      fmt: { semi: false },
    });
  });

  it('does not spread a Promise', async () => {
    const projectPath = createTempDir();
    const viteConfigPath = path.join(projectPath, 'vite.config.mjs');
    const viteConfig =
      "const config = Promise.resolve({ base: '/app/' });\nexport default () => { return config; };\n";
    fs.writeFileSync(viteConfigPath, viteConfig);
    const inspection = inspectInitCommand('fmt', ['--migrate=prettier'], projectPath);
    const generated = path.join(projectPath, '.oxfmtrc.json');
    fs.writeFileSync(generated, '{ "semi": false }');

    await expect(applyToolInitConfigToViteConfig(inspection)).rejects.toThrow('Failed to merge');

    expect(fs.readFileSync(viteConfigPath, 'utf8')).toBe(viteConfig);
    expect(fs.existsSync(generated)).toBe(true);
  });

  it('adds the Prettier settings after a spread and keeps the generated file', async () => {
    const projectPath = createTempDir();
    const viteConfigPath = path.join(projectPath, 'vite.config.ts');
    fs.writeFileSync(
      viteConfigPath,
      `import { defineConfig } from 'vite-plus';\nimport shared from '@app/config';\n\nexport default defineConfig({ ...shared, base: '/' });\n`,
    );
    const inspection = inspectInitCommand('fmt', ['--migrate=prettier'], projectPath);
    const generated = path.join(projectPath, '.oxfmtrc.json');
    fs.writeFileSync(generated, '{ "semi": false }');
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await applyToolInitConfigToViteConfig(inspection);

    const warning = warn.mock.calls.flat().join(' ');
    warn.mockRestore();
    expect(result.action).toBe('added');
    expect(fs.readFileSync(viteConfigPath, 'utf8')).toMatch(
      /\.\.\.shared,\s*fmt: \{ semi: false \},\s*base/,
    );
    expect(fs.existsSync(generated)).toBe(true);
    expect(warning).toContain(
      'Check that the merged config applies, then delete the file if nothing else uses it.',
    );
  });
});
