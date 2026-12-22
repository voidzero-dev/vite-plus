import { describe, expect, it } from 'vitest';

import { insertFirstProperty, parseConfig, stringLiteral } from '../config-edit.ts';

function parse(source: string) {
  return parseConfig('vite.config.ts', source);
}

/** Add a property to the first config object in `source`. */
function add(source: string) {
  const { objects, comments } = parse(source);
  return insertFirstProperty(
    source,
    objects[0],
    "dotenv: { ssrInjectMode: 'auto-load' }",
    comments,
  );
}

describe('insertFirstProperty', () => {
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

  it('keeps comments with the property they describe', () => {
    expect(
      add(
        "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  // React support\n  plugins: [],\n});\n",
      ),
    ).toBe(
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  dotenv: { ssrInjectMode: 'auto-load' },\n  // React support\n  plugins: [],\n});\n",
    );
  });
});

const quoteOf = (source: string) => parse(source).quote;

describe('parseConfig', () => {
  it('finds each config object, and no nested one', () => {
    expect(parse('export default { server: { proxy: {} } };\n').objects).toHaveLength(1);
    expect(parse('const config = { plugins: [] };\nexport default config;\n').objects).toEqual([]);
    const branches = '({ mode }) => {\n  if (mode) return {};\n  return {};\n}';
    expect(parse(`export default defineConfig(${branches});\n`).objects).toHaveLength(2);
  });

  it('takes the quote of the first string, or double quotes', () => {
    expect(quoteOf("import { defineConfig } from 'vite-plus';\nexport default {};\n")).toBe("'");
    expect(quoteOf('const { defineConfig } = require("vite-plus");\nmodule.exports = {};\n')).toBe(
      '"',
    );
    expect(quoteOf("export default { server: { host: 'localhost' } };\n")).toBe("'");
    expect(quoteOf('export default { server: { port: 3000 } };\n')).toBe('"');
  });
});

describe('stringLiteral', () => {
  it('escapes the quote and backslashes', () => {
    expect(stringLiteral('env.d.ts', '"')).toBe('"env.d.ts"');
    expect(stringLiteral("it's", "'")).toBe(String.raw`'it\'s'`);
    expect(stringLiteral(String.raw`a\b`, '"')).toBe(String.raw`"a\\b"`);
  });
});
