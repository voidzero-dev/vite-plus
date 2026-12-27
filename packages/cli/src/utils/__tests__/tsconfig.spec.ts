import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { JsonObject } from '../json.ts';
import { readJsonFile } from '../json.ts';
import {
  findTsconfigFiles,
  hasTypesToRewriteInTsconfig,
  includePatternCoversDotFiles,
  removeDeprecatedTsconfigFalseOption,
  replaceFileInTsconfig,
  widenTsconfigInclude,
  rewriteTypesInTsconfig,
} from '../tsconfig.ts';

describe('findTsconfigFiles', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsconfig-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('finds all tsconfig variants', () => {
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.app.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.node.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.build.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'other.json'), '{}');
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

    const files = findTsconfigFiles(tmpDir);
    const expected = [
      path.join(tmpDir, 'tsconfig.app.json'),
      path.join(tmpDir, 'tsconfig.build.json'),
      path.join(tmpDir, 'tsconfig.json'),
      path.join(tmpDir, 'tsconfig.node.json'),
    ];
    expect(new Set(files)).toEqual(new Set(expected));
    expect(files).toHaveLength(4);
  });

  it('returns empty array for non-existent directory', () => {
    expect(findTsconfigFiles('/non-existent-dir-12345')).toEqual([]);
  });

  it('returns empty array when no tsconfig files exist', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');
    expect(findTsconfigFiles(tmpDir)).toEqual([]);
  });
});

describe.each(['esModuleInterop', 'allowSyntheticDefaultImports'])(
  'removeDeprecatedTsconfigFalseOption — %s',
  (option) => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsconfig-test-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function writeAndRemove(filePath: string, content: string): string {
      fs.writeFileSync(filePath, content);
      const result = removeDeprecatedTsconfigFalseOption(filePath, option);
      expect(result).toBe(true);
      return fs.readFileSync(filePath, 'utf8');
    }

    it('removes option: false (middle property)', () => {
      const filePath = path.join(tmpDir, 'tsconfig.json');
      expect(
        writeAndRemove(
          filePath,
          `{
  "compilerOptions": {
    "target": "ES2023",
    "${option}": false,
    "strict": true
  }
}`,
        ),
      ).toMatchInlineSnapshot(`
        "{
          "compilerOptions": {
            "target": "ES2023",
            "strict": true
          }
        }"
      `);
    });

    it('preserves comments in JSONC', () => {
      const filePath = path.join(tmpDir, 'tsconfig.json');
      expect(
        writeAndRemove(
          filePath,
          `{
  // This is a comment
  "compilerOptions": {
    "target": "ES2023",
    "${option}": false,
    /* block comment */
    "strict": true
  }
}`,
        ),
      ).toMatchInlineSnapshot(`
        "{
          // This is a comment
          "compilerOptions": {
            "target": "ES2023",
            /* block comment */
            "strict": true
          }
        }"
      `);
    });

    it('handles option: false as last property', () => {
      const filePath = path.join(tmpDir, 'tsconfig.json');
      expect(
        writeAndRemove(
          filePath,
          `{
  "compilerOptions": {
    "target": "ES2023",
    "${option}": false
  }
}`,
        ),
      ).toMatchInlineSnapshot(`
        "{
          "compilerOptions": {
            "target": "ES2023"
          }
        }"
      `);
    });

    it('handles inline block comment next to option: false', () => {
      const filePath = path.join(tmpDir, 'tsconfig.json');
      expect(
        writeAndRemove(
          filePath,
          `{
  "compilerOptions": {
    "target": "ES2023",
    "${option}": false /* reason */,
    "strict": true
  }
}`,
        ),
      ).toMatchInlineSnapshot(`
        "{
          "compilerOptions": {
            "target": "ES2023" /* reason */,
            "strict": true
          }
        }"
      `);
    });

    it('handles compact single-line JSON', () => {
      const filePath = path.join(tmpDir, 'tsconfig.json');
      expect(
        writeAndRemove(filePath, `{"compilerOptions":{"${option}": false, "strict": true}}`),
      ).toMatchInlineSnapshot(`"{"compilerOptions":{"strict": true}}"`);
    });

    it('handles compact single-line JSONC with spaces', () => {
      const filePath = path.join(tmpDir, 'tsconfig.json');
      expect(
        writeAndRemove(filePath, `{ "compilerOptions": { "${option}": false, "strict": true } }`),
      ).toMatchInlineSnapshot(`"{ "compilerOptions": {"strict": true } }"`);
    });

    it('leaves option: true untouched', () => {
      const filePath = path.join(tmpDir, 'tsconfig.json');
      const original = JSON.stringify({ compilerOptions: { [option]: true } }, null, 2);
      fs.writeFileSync(filePath, original);

      const result = removeDeprecatedTsconfigFalseOption(filePath, option);
      expect(result).toBe(false);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(original);
    });

    it('returns false for non-existent file', () => {
      expect(removeDeprecatedTsconfigFalseOption('/non-existent-file.json', option)).toBe(false);
    });

    it('returns false when no compilerOptions', () => {
      const filePath = path.join(tmpDir, 'tsconfig.json');
      fs.writeFileSync(filePath, '{}');

      expect(removeDeprecatedTsconfigFalseOption(filePath, option)).toBe(false);
    });

    it('returns false when option is not present', () => {
      const filePath = path.join(tmpDir, 'tsconfig.json');
      fs.writeFileSync(filePath, JSON.stringify({ compilerOptions: { strict: true } }, null, 2));

      expect(removeDeprecatedTsconfigFalseOption(filePath, option)).toBe(false);
    });
  },
);

describe('rewriteTypesInTsconfig', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsconfig-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rewrites tsdown/client to vite-plus/pack/client', () => {
    const filePath = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(
      filePath,
      `{
  "compilerOptions": {
    "types": ["tsdown/client"]
  }
}`,
    );

    expect(rewriteTypesInTsconfig(filePath)).toBe(true);
    expect(fs.readFileSync(filePath, 'utf8')).toMatchInlineSnapshot(`
      "{
        "compilerOptions": {
          "types": ["vite-plus/pack/client"]
        }
      }"
    `);
  });

  it('migrates removed Vite+ test type entries without changing retained entries', () => {
    const filePath = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        compilerOptions: {
          types: [
            'vite-plus/test/coverage',
            'vite-plus/test/reporters',
            'vite-plus/test/environments',
            'vite-plus/test/snapshot',
            'vite-plus/test/mocker',
            'vite-plus/test/globals',
          ],
        },
      }),
    );
    expect(hasTypesToRewriteInTsconfig(filePath)).toBe(true);
    expect(rewriteTypesInTsconfig(filePath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8')).compilerOptions.types).toEqual([
      'vite-plus/test/node',
      'vite-plus/test/node',
      'vite-plus/test/runtime',
      'vite-plus/test/runtime',
      'vite-plus/test/mocker',
      'vite-plus/test/globals',
    ]);
    expect(hasTypesToRewriteInTsconfig(filePath)).toBe(false);
    expect(rewriteTypesInTsconfig(filePath)).toBe(false);
  });

  it('restores removed WebDriverIO type entries and preserves community entries', () => {
    const filePath = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        compilerOptions: {
          types: [
            'vite-plus/test/browser-webdriverio',
            'vite-plus/test/browser-webdriverio/context',
            '@vitest/browser-webdriverio/context',
            '@vitest/browser-webdriverio/future',
          ],
        },
      }),
    );
    expect(rewriteTypesInTsconfig(filePath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8')).compilerOptions.types).toEqual([
      '@vitest/browser-webdriverio',
      'vite-plus/test/browser/context',
      '@vitest/browser-webdriverio/context',
      '@vitest/browser-webdriverio/future',
    ]);
    expect(rewriteTypesInTsconfig(filePath)).toBe(false);
  });

  it('keeps tsdown/client and migrates other entries when tsdown is kept', () => {
    const filePath = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        compilerOptions: { types: ['tsdown/client', 'vite-plus/test/coverage'] },
      }),
    );
    expect(hasTypesToRewriteInTsconfig(filePath, true)).toBe(true);
    expect(rewriteTypesInTsconfig(filePath, true)).toBe(true);
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8')).compilerOptions.types).toEqual([
      'tsdown/client',
      'vite-plus/test/node',
    ]);
    expect(hasTypesToRewriteInTsconfig(filePath, true)).toBe(false);
    expect(rewriteTypesInTsconfig(filePath, true)).toBe(false);
  });

  it('preserves vite/client (issue #2004: vite refs stay outside config files)', () => {
    const filePath = path.join(tmpDir, 'tsconfig.json');
    const original = `{
  "compilerOptions": {
    "types": ["vite/client"]
  }
}`;
    fs.writeFileSync(filePath, original);

    expect(rewriteTypesInTsconfig(filePath)).toBe(false);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(original);
  });

  it('rewrites tsdown/client but preserves vite/client in the same array', () => {
    const filePath = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(
      filePath,
      `{
  "compilerOptions": {
    "types": ["tsdown/client", "vite/client"]
  }
}`,
    );

    expect(rewriteTypesInTsconfig(filePath)).toBe(true);
    expect(fs.readFileSync(filePath, 'utf8')).toMatchInlineSnapshot(`
      "{
        "compilerOptions": {
          "types": ["vite-plus/pack/client", "vite/client"]
        }
      }"
    `);
  });

  it('returns false for non-existent file', () => {
    expect(rewriteTypesInTsconfig('/non-existent-file.json')).toBe(false);
  });
});

describe('removeDeprecatedTsconfigFalseOption — combined removal', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsconfig-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('removes both esModuleInterop and allowSyntheticDefaultImports when both are false', () => {
    const filePath = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(
      filePath,
      `{
  "compilerOptions": {
    "target": "ES2023",
    "esModuleInterop": false,
    "allowSyntheticDefaultImports": false,
    "strict": true
  }
}`,
    );

    expect(removeDeprecatedTsconfigFalseOption(filePath, 'esModuleInterop')).toBe(true);
    expect(removeDeprecatedTsconfigFalseOption(filePath, 'allowSyntheticDefaultImports')).toBe(
      true,
    );
    expect(fs.readFileSync(filePath, 'utf8')).toMatchInlineSnapshot(`
      "{
        "compilerOptions": {
          "target": "ES2023",
          "strict": true
        }
      }"
    `);
  });
});

describe('widenTsconfigInclude', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsconfig-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function readTsconfig() {
    return fs.readFileSync(path.join(tmpDir, 'tsconfig.json'), 'utf8');
  }

  it('removes the include list and keeps comments', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      `{
  "compilerOptions": {
    /* Linting */
    "noUnusedLocals": true
  },
  "include": ["src"]
}
`,
    );

    expect(widenTsconfigInclude(tmpDir)).toBe(true);
    expect(readTsconfig()).toMatchInlineSnapshot(`
      "{
        "compilerOptions": {
          /* Linting */
          "noUnusedLocals": true
        }
      }
      "
    `);
  });

  it('keeps a tsconfig with project references', () => {
    const tsconfig = '{ "include": ["src"], "references": [{ "path": "./tsconfig.node.json" }] }';
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), tsconfig);

    expect(widenTsconfigInclude(tmpDir)).toBe(false);
    expect(readTsconfig()).toBe(tsconfig);
  });

  it('keeps a tsconfig with files', () => {
    const tsconfig = '{ "include": ["src"], "files": ["env.d.ts"] }';
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), tsconfig);

    expect(widenTsconfigInclude(tmpDir)).toBe(false);
    expect(readTsconfig()).toBe(tsconfig);
  });

  it('removes an include list with several entries for visible paths', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      `{
  "compilerOptions": { "strict": true },
  "include": ["src", "tests/**/*", "./scripts", "**/*"]
}
`,
    );

    expect(widenTsconfigInclude(tmpDir)).toBe(true);
    expect(readTsconfig()).toMatchInlineSnapshot(`
      "{
        "compilerOptions": { "strict": true }
      }
      "
    `);
  });

  // React Router includes its generated route types from a hidden directory,
  // which TypeScript's default `**/*` skips (issue: `href("/typo")` stops erroring).
  it('keeps React Router route types and replaces visible paths with **/*', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      `{
  "include": [
    // Generated route types
    ".react-router/types/**/*",
    "app/**/*"
  ],
  "compilerOptions": {
    "rootDirs": [".", "./.react-router/types"]
  }
}
`,
    );

    expect(widenTsconfigInclude(tmpDir)).toBe(true);
    expect(readTsconfig()).toMatchInlineSnapshot(`
      "{
        "include": [
          "**/*",
          // Generated route types
          ".react-router/types/**/*"
        ],
        "compilerOptions": {
          "rootDirs": [".", "./.react-router/types"]
        }
      }
      "
    `);
    expect(widenTsconfigInclude(tmpDir)).toBe(false);
  });

  it('keeps every entry for hidden paths next to **/*', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      `{
  "include": ["app", "**/.server/**/*", "src", "**/.client/**/*", ".react-router/types/**/*"]
}
`,
    );

    expect(widenTsconfigInclude(tmpDir)).toBe(true);
    expect(readTsconfig()).toMatchInlineSnapshot(`
      "{
        "include": [
          "**/*",
          "**/.server/**/*",
          "**/.client/**/*",
          ".react-router/types/**/*"
        ]
      }
      "
    `);
  });

  it('leaves an include list that already pairs **/* with hidden paths unchanged', () => {
    const tsconfig = `{
  "include": ["**/*", ".react-router/types/**/*"]
}
`;
    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), tsconfig);

    expect(widenTsconfigInclude(tmpDir)).toBe(false);
    expect(readTsconfig()).toBe(tsconfig);
  });
});

describe('replaceFileInTsconfig', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsconfig-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function replace(config: object, extension: string): JsonObject {
    const file = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(file, JSON.stringify(config));
    const viteConfig = (name: string) => path.join(tmpDir, `vite.config.${name}`);
    replaceFileInTsconfig(file, viteConfig('ts'), viteConfig(extension));
    return readJsonFile(file);
  }

  it.each([
    ['a path', { include: ['vite.config.ts'] }, { include: ['vite.config.mts'] }],
    ['a relative path', { include: ['./vite.config.ts'] }, { include: ['./vite.config.mts'] }],
    [
      'each list',
      { files: ['vite.config.ts'], include: ['src'], exclude: ['dist', 'vite.config.ts'] },
      { files: ['vite.config.mts'], include: ['src'], exclude: ['dist', 'vite.config.mts'] },
    ],
    [
      'a pattern that covers only the old name',
      { include: ['*.config.ts'] },
      { include: ['*.config.ts', 'vite.config.mts'] },
    ],
    [
      'an excluded pattern that covers only the old name',
      { exclude: ['*.config.ts'] },
      { exclude: ['*.config.ts', 'vite.config.mts'] },
    ],
  ])('replaces the file in %s', (_, config, expected) => {
    expect(replace(config, 'mts')).toEqual(expected);
  });

  it.each([
    ['a pattern that covers both names', { include: ['vite.config.*'] }],
    ['no lists', { compilerOptions: { strict: true } }],
    ['other files', { include: ['src', 'vitest.config.ts', 'packages/ui/vite.config.ts'] }],
  ])('leaves a tsconfig with %s unchanged', (_, config) => {
    expect(replace(config, 'mts')).toEqual(config);
  });

  it.each([
    [{ include: ['vite.config.ts'] }, { include: ['vite.config.js'] }],
    [{ include: ['vite.config.*'] }, { include: ['vite.config.*'] }],
    [
      { include: ['vite.config.ts', 'vitest.config.ts'] },
      { include: ['vite.config.js', 'vitest.config.ts'] },
    ],
    [{ files: ['src/main.ts', 'vite.config.ts'] }, { files: ['src/main.ts', 'vite.config.js'] }],
  ])('allows a JavaScript file that %j needs', (config, expected) => {
    const compilerOptions = { noEmit: true };
    expect(replace({ ...config, compilerOptions }, 'js')).toEqual({
      ...expected,
      compilerOptions: { ...compilerOptions, allowJs: true },
    });
  });

  it.each([
    [{ include: ['src', 'vite.config.ts'] }, { include: ['src', 'vite.config.js'] }],
    [{ include: ['**/*.ts'] }, { include: ['**/*.ts'] }],
    [{ exclude: ['vite.config.ts'] }, { exclude: ['vite.config.js'] }],
  ])('does not allow JavaScript in the other files of %j', (config, expected) => {
    expect(replace(config, 'js')).toEqual(expected);
  });

  // TypeScript reports TS5055 if the output of a JavaScript file replaces the file.
  it.each([
    [{ composite: true }, { composite: true, emitDeclarationOnly: true }],
    [{ strict: true }, { strict: true, noEmit: true }],
    [
      { composite: true, outDir: 'dist' },
      { composite: true, outDir: 'dist' },
    ],
    [
      { composite: true, noEmit: true },
      { composite: true, noEmit: true },
    ],
  ])('does not write over a JavaScript file with %j', (compilerOptions, expected) => {
    expect(replace({ compilerOptions, include: ['vite.config.ts'] }, 'js')).toEqual({
      compilerOptions: { ...expected, allowJs: true },
      include: ['vite.config.js'],
    });
    expect(replace({ compilerOptions, include: ['vite.config.ts'] }, 'mts')).toEqual({
      compilerOptions,
      include: ['vite.config.mts'],
    });
  });

  it('keeps an `allowJs` option from a base', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.base.json'),
      '{ "compilerOptions": { "allowJs": true } }',
    );
    const config = { extends: './tsconfig.base.json', include: ['vite.config.ts'] };

    expect(replace(config, 'js')).toEqual({ ...config, include: ['vite.config.js'] });
  });

  it('ignores an invalid tsconfig', () => {
    const file = path.join(tmpDir, 'tsconfig.json');
    fs.writeFileSync(file, '{ "include": ["vite.config.ts"');

    replaceFileInTsconfig(
      file,
      path.join(tmpDir, 'vite.config.ts'),
      path.join(tmpDir, 'vite.config.mts'),
    );

    expect(fs.readFileSync(file, 'utf8')).toBe('{ "include": ["vite.config.ts"');
  });
});

describe('includePatternCoversDotFiles', () => {
  it.each([
    '.react-router/types/**/*',
    './.react-router/types',
    '**/.server/**/*',
    '**/.*/**/*',
    '**/.*',
    'src/.hidden/**',
    '.eslintrc.cjs',
    String.raw`src\.hidden`,
  ])('%s covers hidden paths', (pattern) => {
    expect(includePatternCoversDotFiles(pattern)).toBe(true);
  });

  it.each(['**/*', 'src', './src', '../shared/**/*', 'app/**/*', 'tests', '*.ts', '**/*.d.ts'])(
    '%s does not cover hidden paths',
    (pattern) => {
      expect(includePatternCoversDotFiles(pattern)).toBe(false);
    },
  );
});
