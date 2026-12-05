import { describe, expect, it } from 'vitest';

import { addConfigProperty, configObjects } from '../config-edit.ts';

function add(source: string) {
  return addConfigProperty('vite.config.ts', source, 'dotenv', "{ ssrInjectMode: 'auto-load' }");
}

describe('addConfigProperty', () => {
  it('keeps semicolons, indentation, and one-line objects', () => {
    expect(add('export default {};\n')).toBe(
      "export default { dotenv: { ssrInjectMode: 'auto-load' } };\n",
    );
    expect(add('export default { plugins: [] }\n')).toBe(
      "export default { dotenv: { ssrInjectMode: 'auto-load' }, plugins: [] }\n",
    );
    expect(
      add(
        "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n\tplugins: [],\n});\n",
      ),
    ).toBe(
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n\tdotenv: { ssrInjectMode: 'auto-load' },\n\tplugins: [],\n});\n",
    );
    expect(
      add(
        "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig(() => {\n  return {\n    plugins: [],\n  };\n});\n",
      ),
    ).toBe(
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig(() => {\n  return {\n    dotenv: { ssrInjectMode: 'auto-load' },\n    plugins: [],\n  };\n});\n",
    );
  });

  it('finds the config behind satisfies, as, and parentheses', () => {
    expect(add('export default { plugins: [] } satisfies UserConfig;\n')).toContain(
      "export default { dotenv: { ssrInjectMode: 'auto-load' }, plugins: [] } satisfies UserConfig;",
    );
    expect(add('export default ({ plugins: [] } as UserConfig);\n')).toContain(
      "({ dotenv: { ssrInjectMode: 'auto-load' }, plugins: [] } as UserConfig)",
    );
    expect(
      add('const config = defineConfig({ plugins: [] });\nexport default config;\n'),
    ).toContain("defineConfig({ dotenv: { ssrInjectMode: 'auto-load' }, plugins: [] })");
  });

  it('gives up on a config that has the key or no single config object', () => {
    expect(add('export default { dotenv: {} };\n')).toBeUndefined();
    expect(add('const config = { plugins: [] };\nexport default config;\n')).toBeUndefined();
    expect(
      add(
        'export default defineConfig(({ mode }) => {\n  if (mode) return {};\n  return {};\n});\n',
      ),
    ).toBeUndefined();
  });

  it('does not take nested objects for the config', () => {
    expect(
      configObjects('vite.config.ts', 'export default { server: { proxy: {} } };\n'),
    ).toHaveLength(1);
  });
});
