import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  addFmtIgnorePattern,
  ignoreInFormatter,
  includeCovers,
  includeInTsconfig,
} from '../project-setup.ts';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-setup-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string) {
  fs.writeFileSync(path.join(dir, name), content);
}

function read(name: string) {
  return fs.readFileSync(path.join(dir, name), 'utf8');
}

describe('includeCovers', () => {
  it('matches files, wildcards, and directories', () => {
    expect(includeCovers('env.d.ts', 'env.d.ts')).toBe(true);
    expect(includeCovers('**/*', 'env.d.ts')).toBe(true);
    expect(includeCovers('*.d.ts', 'env.d.ts')).toBe(true);
    expect(includeCovers('.', 'env.d.ts')).toBe(true);
    expect(includeCovers('src', 'src/env.d.ts')).toBe(true);
    expect(includeCovers('./src/', 'src/env.d.ts')).toBe(true);
    expect(includeCovers('src', 'env.d.ts')).toBe(false);
    expect(includeCovers('src/**/*.ts', 'env.d.ts')).toBe(false);
  });
});

describe('includeInTsconfig', () => {
  it('adds the file to the include of tsconfig.app.json and keeps comments', () => {
    write('tsconfig.json', '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }\n');
    write(
      'tsconfig.app.json',
      '{\n  // app sources\n  "compilerOptions": { "strict": true },\n  "include": ["src"]\n}\n',
    );
    expect(includeInTsconfig(dir, 'env.d.ts')).toBe('tsconfig.app.json');
    expect(read('tsconfig.app.json')).toBe(
      '{\n  // app sources\n  "compilerOptions": { "strict": true },\n  "include": [\n    "src",\n    "env.d.ts"\n  ]\n}\n',
    );
    expect(read('tsconfig.json')).toContain('"files": []');
  });

  it('leaves a tsconfig that already covers the file', () => {
    write('tsconfig.json', '{ "include": ["src", "*.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toBeUndefined();
    expect(includeInTsconfig(dir, 'src/env.d.ts')).toBeUndefined();
    expect(read('tsconfig.json')).toBe('{ "include": ["src", "*.d.ts"] }\n');
  });

  it('leaves a tsconfig without include, and a project without tsconfig', () => {
    expect(includeInTsconfig(dir, 'env.d.ts')).toBeUndefined();
    write('tsconfig.json', '{ "compilerOptions": {} }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toBeUndefined();
    expect(read('tsconfig.json')).toBe('{ "compilerOptions": {} }\n');
  });
});

function add(source: string) {
  return addFmtIgnorePattern('vite.config.ts', source, 'env.d.ts');
}

describe('addFmtIgnorePattern', () => {
  it('adds ignorePatterns to an empty fmt object', () => {
    expect(
      add(
        "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  fmt: {},\n});\n",
      ),
    ).toBe(
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  fmt: { ignorePatterns: ['env.d.ts'] },\n});\n",
    );
  });

  it('adds ignorePatterns before the first fmt option', () => {
    expect(
      add(
        'import { defineConfig } from "vite-plus";\n\nexport default defineConfig({\n  fmt: {\n    semi: false,\n  },\n});\n',
      ),
    ).toBe(
      'import { defineConfig } from "vite-plus";\n\nexport default defineConfig({\n  fmt: {\n    ignorePatterns: ["env.d.ts"],\n    semi: false,\n  },\n});\n',
    );
    expect(add('export default { fmt: { semi: false } };\n')).toBe(
      "export default { fmt: { ignorePatterns: ['env.d.ts'], semi: false } };\n",
    );
  });

  it('appends to an existing ignorePatterns array', () => {
    expect(add("export default { fmt: { ignorePatterns: ['dist'] } };\n")).toBe(
      "export default { fmt: { ignorePatterns: ['dist', 'env.d.ts'] } };\n",
    );
    expect(add('export default { fmt: { ignorePatterns: [] } };\n')).toBe(
      "export default { fmt: { ignorePatterns: ['env.d.ts'] } };\n",
    );
    expect(
      add("export default {\n  fmt: {\n    ignorePatterns: [\n      'dist',\n    ],\n  },\n};\n"),
    ).toBe(
      "export default {\n  fmt: {\n    ignorePatterns: [\n      'dist',\n      'env.d.ts',\n    ],\n  },\n};\n",
    );
  });

  it('finds fmt in the object that a defineConfig callback returns', () => {
    expect(
      add(
        "import { defineConfig } from 'vite-plus';\nexport default defineConfig(() => ({ fmt: {} }));\n",
      ),
    ).toBe(
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig(() => ({ fmt: { ignorePatterns: ['env.d.ts'] } }));\n",
    );
    expect(
      add(
        "import { defineConfig } from 'vite-plus';\nexport default defineConfig(() => {\n  return { fmt: {} };\n});\n",
      ),
    ).toContain("return { fmt: { ignorePatterns: ['env.d.ts'] } };");
  });

  it('keeps a config that already ignores the file', () => {
    const source = "export default { fmt: { ignorePatterns: ['env.d.ts'] } };\n";
    expect(add(source)).toBe(source);
  });

  it('gives up on a fmt value that is not an object literal', () => {
    expect(add("import fmt from './fmt';\nexport default { fmt };\n")).toBeUndefined();
    expect(add('export default { fmt: { ignorePatterns: patterns } };\n')).toBeUndefined();
    expect(add('export default { lint: { fmt: {} } };\n')).toBeUndefined();
  });
});

describe('ignoreInFormatter', () => {
  it('adds fmt to a config without it', () => {
    write(
      'vite.config.ts',
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  plugins: [],\n});\n",
    );
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual({
      status: 'added',
      configFile: 'vite.config.ts',
    });
    expect(read('vite.config.ts')).toBe(
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  fmt: { ignorePatterns: ['env.d.ts'] },\n  plugins: [],\n});\n",
    );
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual({
      status: 'present',
      configFile: 'vite.config.ts',
    });
  });

  it('asks the user when there is no config or no fmt object literal', () => {
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual({ status: 'manual', configFile: undefined });
    write('vite.config.ts', "import fmt from './fmt';\nexport default { fmt };\n");
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual({
      status: 'manual',
      configFile: 'vite.config.ts',
    });
  });
});
