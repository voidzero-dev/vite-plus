import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  addFmtIgnorePattern,
  ignoreInFormatter,
  ignoresFile,
  includeCovers,
  includeInTestTsconfigs,
  includeInTsconfig,
  missingOxfmtIgnore,
  needsVitePlusTypes,
} from '../project-setup.ts';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-setup-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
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

  it('skips hidden files and directories unless the entry names them, as TypeScript does', () => {
    expect(includeCovers('**/*', '.varlock/env.d.ts')).toBe(false);
    expect(includeCovers('.', '.varlock/env.d.ts')).toBe(false);
    expect(includeCovers('src', 'src/.generated/env.d.ts')).toBe(false);
    expect(includeCovers('*.d.ts', '.env.d.ts')).toBe(false);
    expect(includeCovers('.varlock', '.varlock/env.d.ts')).toBe(true);
    expect(includeCovers('.varlock/**/*', '.varlock/env.d.ts')).toBe(true);
    expect(includeCovers('**/.*', '.env.d.ts')).toBe(true);
  });
});

/** A tsconfig that only names other ones. */
function solution(...paths: Array<string>): string {
  return JSON.stringify({ files: [], references: paths.map((target) => ({ path: target })) });
}

describe('includeInTestTsconfigs', () => {
  it('adds the file to the tsconfigs of tests that extend the one of the app', () => {
    const names = ['./tsconfig.app.json', './tsconfig.vitest.json', './tsconfig.node.json'];
    write('tsconfig.json', solution(...names, './worker'));
    write('tsconfig.app.json', '{ "include": ["src"], "exclude": ["src/**/__tests__/*"] }\n');
    const tests = (lists: string) =>
      write('tsconfig.vitest.json', `{ "extends": "./tsconfig.app.json", ${lists} }\n`);
    tests('"include": ["src/**/__tests__/*", "env.d.ts"], "exclude": []');
    // This one has the config files of the tools.
    write('tsconfig.node.json', '{ "extends": "./tsconfig.app.json", "include": ["*.ts"] }\n');
    // This one has other global types.
    write('worker/tsconfig.json', '{ "include": ["src"] }\n');
    const added = [{ status: 'added', tsconfig: 'tsconfig.vitest.json' }];
    expect(includeInTestTsconfigs(dir, 'env.varlock.d.ts')).toEqual(added);
    expect(read('tsconfig.vitest.json')).toContain(
      '"include": ["src/**/__tests__/*", "env.d.ts", "env.varlock.d.ts"]',
    );
    expect(includeInTestTsconfigs(dir, 'env.varlock.d.ts')).toEqual([]);
    // It has the files of the app, and the user hears about those from the check of the app.
    tests('"compilerOptions": {}');
    expect(includeInTestTsconfigs(dir, 'env.varlock.d.ts')).toEqual([]);
    write('tsconfig.app.json', '{ "extends": "missing", "include": ["src"] }\n');
    expect(includeInTestTsconfigs(dir, 'env.varlock.d.ts')).toEqual([]);
  });

  it('does nothing without a tsconfig that references the one of the app', () => {
    write('tsconfig.json', '{ "include": ["src"] }\n');
    expect(includeInTestTsconfigs(dir, 'env.d.ts')).toEqual([]);
    write('tsconfig.app.json', '{ "include": ["src"] }\n');
    write('tsconfig.vitest.json', '{ "extends": "./tsconfig.app.json", "include": ["test"] }\n');
    expect(includeInTestTsconfigs(dir, 'env.d.ts')).toEqual([]);
  });
});

describe('includeInTsconfig', () => {
  it('adds the file to the include of tsconfig.app.json, on one line, and keeps comments', () => {
    write('tsconfig.json', '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }\n');
    write(
      'tsconfig.app.json',
      '{\n  // app sources\n  "compilerOptions": { "strict": true },\n  "include": ["src"]\n}\n',
    );
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'added',
      tsconfig: 'tsconfig.app.json',
    });
    expect(read('tsconfig.app.json')).toBe(
      '{\n  // app sources\n  "compilerOptions": { "strict": true },\n  "include": ["src", "env.d.ts"]\n}\n',
    );
    expect(read('tsconfig.json')).toContain('"files": []');
  });

  it('adds the file to an include that spans lines, and to an empty one', () => {
    write('tsconfig.json', '{\n  "include": [\n    "src/**/*.ts",\n    "src/**/*.vue"\n  ]\n}\n');
    includeInTsconfig(dir, 'env.d.ts');
    expect(read('tsconfig.json')).toBe(
      '{\n  "include": [\n    "src/**/*.ts",\n    "src/**/*.vue",\n    "env.d.ts"\n  ]\n}\n',
    );
    write('tsconfig.json', '{ "include": [] }\n');
    includeInTsconfig(dir, 'env.d.ts');
    expect(read('tsconfig.json')).toBe('{ "include": ["env.d.ts"] }\n');
  });

  it('leaves a tsconfig that already covers the file', () => {
    write('tsconfig.json', '{ "include": ["src", "*.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
    expect(includeInTsconfig(dir, 'src/env.d.ts')).toEqual({ status: 'covered' });
    expect(read('tsconfig.json')).toBe('{ "include": ["src", "*.d.ts"] }\n');
    // Without `include`, `files`, or `extends`, TypeScript includes every file.
    write('tsconfig.json', '{ "compilerOptions": {} }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
  });

  it('adds a types file in a hidden directory, which wildcards skip', () => {
    write('tsconfig.json', '{ "include": ["**/*"] }\n');
    expect(includeInTsconfig(dir, '.varlock/env.d.ts')).toEqual({
      status: 'added',
      tsconfig: 'tsconfig.json',
    });
    expect(read('tsconfig.json')).toBe('{ "include": ["**/*", ".varlock/env.d.ts"] }\n');
    // The default `include` skips it too, and Vite+ does not write one in its place.
    write('tsconfig.json', '{ "compilerOptions": {} }\n');
    expect(includeInTsconfig(dir, '.varlock/env.d.ts')).toEqual({
      status: 'no-include',
      entries: [{ tsconfig: 'tsconfig.json', include: ['**/*', '.varlock/env.d.ts'] }],
    });
  });

  it('names the include for a types file above an app without one', () => {
    write('apps/web/tsconfig.json', '{ "compilerOptions": {} }\n');
    const web = path.join(dir, 'apps/web');
    expect(includeInTsconfig(dir, 'env.d.ts', web)).toEqual({
      status: 'no-include',
      entries: [{ tsconfig: 'apps/web/tsconfig.json', include: ['**/*', '../../env.d.ts'] }],
    });
    write('apps/web/tsconfig.json', '{ "include": ["**/*", "../../env.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts', web)).toEqual({ status: 'covered' });
  });

  it('names the exclude that leaves the file out', () => {
    write('tsconfig.json', '{ "include": ["src", "*.d.ts"], "exclude": ["dist", "**/*.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'excluded',
      tsconfig: 'tsconfig.json',
      entry: '**/*.d.ts',
    });
    // Below the default `include`, and in the file that the tsconfig extends.
    write('tsconfig.base.json', '{ "exclude": ["./types"] }\n');
    write('tsconfig.json', '{ "extends": "./tsconfig.base.json" }\n');
    expect(includeInTsconfig(dir, 'types/.varlock.d.ts')).toMatchObject({
      status: 'excluded',
      tsconfig: 'tsconfig.base.json',
      entry: './types',
    });
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
    // `files` has no `exclude`.
    write('tsconfig.json', '{ "files": ["env.d.ts"], "exclude": ["*.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
  });

  it('asks the user to add the file to a list of files', () => {
    write('tsconfig.json', '{ "files": ["src/main.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'manual',
      entries: [{ tsconfig: 'tsconfig.json', key: 'files', file: 'env.d.ts' }],
    });
    expect(read('tsconfig.json')).toContain('"files": ["src/main.ts"]');
    write('tsconfig.json', '{ "files": ["./env.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
  });

  it('follows the references of a tsconfig without files of its own', () => {
    write('tsconfig.json', solution('./tsconfig.node.json', './tsconfig.web.json'));
    write('tsconfig.node.json', '{ "include": ["vite.config.ts"] }\n');
    write('tsconfig.web.json', '{ "include": ["src"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'added',
      tsconfig: 'tsconfig.web.json',
    });
    expect(read('tsconfig.web.json')).toBe('{ "include": ["src", "env.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
  });

  it.each(['"files": []', '"include": []', '"files": [], "include": []'])(
    'adds no file to a tsconfig that only has references, with %s',
    (lists) => {
      const references = (...paths: Array<string>) =>
        `{ ${lists}, "references": ${JSON.stringify(paths.map((target) => ({ path: target })))} }\n`;
      // A tool such as Nuxt creates the other one later.
      write('tsconfig.json', references('./.nuxt/tsconfig.json'));
      expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'none' });
      // The one of the client is another such file, with a cycle.
      write('tsconfig.json', references('./client'));
      write('client/tsconfig.json', references('./tsconfig.app.json', '..'));
      write('client/tsconfig.app.json', '{ "include": ["src"] }\n');
      expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
        status: 'added',
        tsconfig: 'client/tsconfig.app.json',
      });
      expect(read('tsconfig.json')).toBe(references('./client'));
    },
  );

  it('asks the user when several references can have the app', () => {
    write('tsconfig.json', solution('./tsconfig.web.json', './server'));
    write('tsconfig.web.json', '{ "include": ["src"] }\n');
    write('server/tsconfig.json', '{ "include": ["src"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'manual',
      entries: [
        { tsconfig: 'tsconfig.web.json', key: 'include', file: 'env.d.ts' },
        { tsconfig: 'server/tsconfig.json', key: 'include', file: '../env.d.ts' },
      ],
    });
    // An `include` would replace the one that the tsconfig inherits.
    write('server/base.json', '{ "include": ["src"] }\n');
    write('server/tsconfig.json', '{ "extends": "./base.json" }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toMatchObject({
      entries: [{ key: 'include' }, { key: 'files', file: '../env.d.ts' }],
    });
    write('server/tsconfig.json', '{ "include": ["src", "../env.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
  });

  it('names the include for several references without one', () => {
    write('tsconfig.json', solution('./apps/web', './ui'));
    write('apps/web/tsconfig.json', '{}\n');
    write('ui/tsconfig.json', '{}\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'no-include',
      entries: [
        { tsconfig: 'apps/web/tsconfig.json', include: ['**/*', '../../env.d.ts'] },
        { tsconfig: 'ui/tsconfig.json', include: ['**/*', '../env.d.ts'] },
      ],
    });
    // An entry alone would take the place of all files there.
    write('ui/tsconfig.json', '{ "include": ["src"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'manual',
      entries: [{ tsconfig: 'ui/tsconfig.json', key: 'include', file: '../env.d.ts' }],
    });
  });

  it('leaves out the references to the tsconfigs of other apps and packages', () => {
    write('tsconfig.json', solution('./apps/web', './packages/ui'));
    write('package.json', '{}\n');
    write('apps/web/tsconfig.json', '{}\n');
    write('packages/ui/package.json', '{}\n');
    write('packages/ui/tsconfig.json', '{ "include": ["src"] }\n');
    const apps = [path.join(dir, 'apps/web')];
    expect(includeInTsconfig(dir, 'env.d.ts', dir, apps)).toEqual({ status: 'covered' });
    // The other references have the code of the project itself.
    write('tsconfig.json', solution('./apps/web', './server'));
    write('server/tsconfig.json', '{ "include": ["src"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts', dir, apps)).toEqual({
      status: 'added',
      tsconfig: 'server/tsconfig.json',
    });
    expect(read('server/tsconfig.json')).toBe('{ "include": ["src", "../env.d.ts"] }\n');
    expect(read('apps/web/tsconfig.json')).toBe('{}\n');
    // The project of the schema is in the app here, and has its own tsconfig.
    write('env/tsconfig.json', '{ "include": ["src"] }\n');
    expect(includeInTsconfig(dir, 'env/env.d.ts', path.join(dir, 'env'), [dir])).toEqual({
      status: 'added',
      tsconfig: 'env/tsconfig.json',
    });
  });

  it('names no tsconfig when only other packages can have the code', () => {
    write('package.json', '{}\n');
    write('tsconfig.json', solution('./packages/ui', './packages/api'));
    for (const name of ['ui', 'api']) {
      write(`packages/${name}/package.json`, '{}\n');
      write(`packages/${name}/tsconfig.json`, '{}\n');
    }
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'other-packages' });
    write('packages/api/tsconfig.json', '{ "include": ["src", "../../env.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
    // The only one has the code of the project.
    write('tsconfig.json', solution('./packages/ui'));
    write('packages/ui/tsconfig.json', '{ "include": ["src"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toMatchObject({ status: 'added' });
    // So does one that is not in another package.
    write('tsconfig.json', solution('./server', './packages/ui', './packages/api'));
    write('packages/ui/tsconfig.json', '{ "include": ["src"] }\n');
    write('server/tsconfig.json', '{ "include": ["src"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'added',
      tsconfig: 'server/tsconfig.json',
    });
  });

  it('reads `${configDir}` as the directory of the tsconfig, also in one that it extends', () => {
    write('tsconfig.json', '{ "include": ["${configDir}/src", "${configDir}/*.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
    write('tsconfig.json', '{ "extends": "./config/base.json" }\n');
    for (const list of [
      '"include": ["${configDir}/**/*"]',
      '"include": ["${configDir}"]',
      '"files": ["${configDir}/env.d.ts"]',
    ]) {
      write('config/base.json', `{ ${list} }\n`);
      expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
    }
    write('config/base.json', '{ "include": ["${configDir}/src"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toMatchObject({ status: 'manual' });
    write('config/base.json', '{ "exclude": ["${configDir}/*.d.ts"], "include": ["../src"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'excluded',
      tsconfig: 'config/base.json',
      entry: '${configDir}/*.d.ts',
    });
  });

  it('follows `extends` to the config that sets the include', () => {
    write('config/base.json', '{ "include": ["../src"] }\n');
    write('tsconfig.json', '{ "extends": "./config/base.json" }\n');
    // Its own `files` adds to the inherited `include`, which an `include` would replace.
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'manual',
      entries: [{ tsconfig: 'tsconfig.json', key: 'files', file: 'env.d.ts' }],
    });
    write('config/base.json', '{ "include": ["../*.d.ts"] }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
    write('config/base.json', '{ "compilerOptions": {} }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'covered' });
    expect(read('tsconfig.json')).toBe('{ "extends": "./config/base.json" }\n');
  });

  it('asks the user to check a config whose `extends` it cannot read', () => {
    write('tsconfig.json', '{ "extends": "./.svelte-kit/tsconfig.json" }\n');
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
      status: 'unreadable',
      tsconfig: 'tsconfig.json',
      file: 'env.d.ts',
    });
  });

  it('sets up the tsconfig of the project for a schema in a directory of it', () => {
    write('tsconfig.json', '{ "include": ["src"] }\n');
    fs.mkdirSync(path.join(dir, 'env'));
    expect(includeInTsconfig(path.join(dir, 'env'), 'env.d.ts', dir)).toEqual({
      status: 'added',
      tsconfig: '../tsconfig.json',
    });
    expect(read('tsconfig.json')).toBe('{ "include": ["src", "env/env.d.ts"] }\n');
  });

  it('keeps CRLF line endings', () => {
    write('tsconfig.json', '{\r\n  "include": [\r\n    "src"\r\n  ]\r\n}\r\n');
    includeInTsconfig(dir, 'env.d.ts');
    expect(read('tsconfig.json')).toBe(
      '{\r\n  "include": [\r\n    "src",\r\n    "env.d.ts"\r\n  ]\r\n}\r\n',
    );
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'asks the user to edit a file that is read-only',
    () => {
      write('tsconfig.json', '{ "include": ["src"] }\n');
      write('vite.config.ts', 'export default {};\n');
      fs.chmodSync(path.join(dir, 'tsconfig.json'), 0o444);
      fs.chmodSync(path.join(dir, 'vite.config.ts'), 0o444);
      expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({
        status: 'manual',
        entries: [{ tsconfig: 'tsconfig.json', key: 'include', file: 'env.d.ts' }],
      });
      expect(ignoreInFormatter(dir, 'env.d.ts')).toMatchObject({ status: 'manual' });
    },
  );

  it('reports a project without tsconfig', () => {
    expect(includeInTsconfig(dir, 'env.d.ts')).toEqual({ status: 'none' });
  });
});

function add(source: string) {
  return addFmtIgnorePattern('vite.config.ts', source, 'env.d.ts');
}

/** A config whose default export must satisfy `type`. */
function satisfied(imports: string, type: string): string {
  return `${imports}\nexport default { plugins: [] } satisfies ${type};\n`;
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
      'export default { fmt: { ignorePatterns: ["env.d.ts"], semi: false } };\n',
    );
  });

  it('appends to an existing ignorePatterns array', () => {
    expect(add("export default { fmt: { ignorePatterns: ['dist'] } };\n")).toBe(
      "export default { fmt: { ignorePatterns: ['dist', 'env.d.ts'] } };\n",
    );
    expect(add('export default { fmt: { ignorePatterns: [] } };\n')).toBe(
      'export default { fmt: { ignorePatterns: ["env.d.ts"] } };\n',
    );
    expect(
      add("export default {\n  fmt: {\n    ignorePatterns: [\n      'dist',\n    ],\n  },\n};\n"),
    ).toBe(
      "export default {\n  fmt: {\n    ignorePatterns: [\n      'dist',\n      'env.d.ts',\n    ],\n  },\n};\n",
    );
  });

  it('keeps the comment in an empty ignorePatterns array', () => {
    expect(
      add(
        'export default {\n  fmt: {\n    ignorePatterns: [\n      // generated files\n    ],\n  },\n};\n',
      ),
    ).toBe(
      'export default {\n  fmt: {\n    ignorePatterns: [\n      "env.d.ts",\n      // generated files\n    ],\n  },\n};\n',
    );
    expect(add('export default { fmt: { ignorePatterns: [/* none yet */] } };\n')).toBe(
      'export default { fmt: { ignorePatterns: ["env.d.ts" /* none yet */] } };\n',
    );
    expect(add('export default { fmt: { ignorePatterns: [ /* none yet */ ] } };\n')).toBe(
      'export default { fmt: { ignorePatterns: ["env.d.ts" /* none yet */ ] } };\n',
    );
  });

  it('keeps the comment at the end of the last pattern with that pattern', () => {
    expect(
      add(
        "export default {\n  fmt: {\n    ignorePatterns: [\n      'dist', // build output\n    ],\n  },\n};\n",
      ),
    ).toBe(
      "export default {\n  fmt: {\n    ignorePatterns: [\n      'dist', // build output\n      'env.d.ts',\n    ],\n  },\n};\n",
    );
    expect(
      add(
        "export default {\n  fmt: {\n    ignorePatterns: [\n      'dist' /* build output */\n    ],\n  },\n};\n",
      ),
    ).toBe(
      "export default {\n  fmt: {\n    ignorePatterns: [\n      'dist', /* build output */\n      'env.d.ts'\n    ],\n  },\n};\n",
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
    for (const pattern of ['env.d.ts', '/env.d.ts', '*.d.ts', '**/*.d.ts']) {
      const source = `export default { fmt: { ignorePatterns: ['${pattern}'] } };\n`;
      expect(add(source)).toBe(source);
    }
  });

  it('adds the file when a pattern only seems to cover it', () => {
    // The formatter does not resolve `./`, and a `!` pattern includes files again.
    expect(add("export default { fmt: { ignorePatterns: ['./env.d.ts'] } };\n")).toBe(
      "export default { fmt: { ignorePatterns: ['./env.d.ts', 'env.d.ts'] } };\n",
    );
    expect(
      add("export default { fmt: { ignorePatterns: ['fixtures/**', '!fixtures/keep.ts'] } };\n"),
    ).toBe(
      "export default { fmt: { ignorePatterns: ['fixtures/**', '!fixtures/keep.ts', 'env.d.ts'] } };\n",
    );
    expect(add("export default { fmt: { ignorePatterns: ['*.d.ts', '!env.d.ts'] } };\n")).toBe(
      "export default { fmt: { ignorePatterns: ['*.d.ts', '!env.d.ts', 'env.d.ts'] } };\n",
    );
  });

  it('adds fmt to a config without it, in the style of the file', () => {
    // Without a string to follow, the quotes are the formatter default.
    expect(add('export default {};\n')).toBe(
      'export default { fmt: { ignorePatterns: ["env.d.ts"] } };\n',
    );
    expect(add("export default { server: { host: 'localhost' } } as const;\n")).toBe(
      "export default { fmt: { ignorePatterns: ['env.d.ts'] }, server: { host: 'localhost' } } as const;\n",
    );
    expect(
      add(
        "import type { UserConfig } from 'vite-plus';\n\nexport default {\n\tplugins: [],\n} satisfies UserConfig;\n",
      ),
    ).toBe(
      "import type { UserConfig } from 'vite-plus';\n\nexport default {\n\tfmt: { ignorePatterns: ['env.d.ts'] },\n\tplugins: [],\n} satisfies UserConfig;\n",
    );
    expect(
      add(
        "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig(() => ({\n    plugins: [],\n}));\n",
      ),
    ).toBe(
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig(() => ({\n    fmt: { ignorePatterns: ['env.d.ts'] },\n    plugins: [],\n}));\n",
    );
    // The `fmt` under `lint` is not the formatter config.
    expect(add('export default { lint: { fmt: {} } };\n')).toBe(
      'export default { fmt: { ignorePatterns: ["env.d.ts"] }, lint: { fmt: {} } };\n',
    );
  });

  it('keeps CRLF line endings', () => {
    expect(add("export default {\r\n  plugins: ['a'],\r\n};\r\n")).toBe(
      "export default {\r\n  fmt: { ignorePatterns: ['env.d.ts'] },\r\n  plugins: ['a'],\r\n};\r\n",
    );
  });

  it('keeps the comment above the first property with that property', () => {
    expect(add('export default {\n  // the app plugins\n  plugins: [],\n};\n')).toBe(
      'export default {\n  fmt: { ignorePatterns: ["env.d.ts"] },\n  // the app plugins\n  plugins: [],\n};\n',
    );
    expect(add('export default { // the config\n  plugins: [],\n};\n')).toBe(
      'export default { // the config\n  fmt: { ignorePatterns: ["env.d.ts"] },\n  plugins: [],\n};\n',
    );
    expect(add('export default {\n  // nothing yet\n};\n')).toBe(
      'export default {\n  fmt: { ignorePatterns: ["env.d.ts"] },\n  // nothing yet\n};\n',
    );
    expect(add('export default { /* nothing yet */ };\n')).toBe(
      'export default { fmt: { ignorePatterns: ["env.d.ts"] } /* nothing yet */ };\n',
    );
  });

  it('leaves a config whose defineConfig has no fmt option', () => {
    for (const module of ['vite', 'vitest/config', './define-config']) {
      expect(
        add(`import { defineConfig } from '${module}';\nexport default defineConfig({});\n`),
      ).toBeUndefined();
    }
  });

  it('edits a config under `satisfies` only for a type from vite-plus', () => {
    const fmt = "fmt: { ignorePatterns: ['env.d.ts'] }, ";
    // The config types of `vite` have no `fmt`: tsc reports TS2353 for the new key.
    for (const source of [
      satisfied("import type { UserConfig } from 'vite';", 'UserConfig'),
      satisfied("import type { UserConfig } from 'vitest/config';", 'UserConfig'),
      satisfied("import type { UserConfig } from 'vite';\ntype Config = UserConfig;", 'Config'),
      satisfied("import type { UserConfig } from 'vite-plus';", 'UserConfig & { extra?: true }'),
      satisfied('', 'GlobalConfig'),
      "import type { UserConfig } from 'vite';\nimport { defineConfig } from 'vite-plus';\nexport default defineConfig({ plugins: [] } satisfies UserConfig);\n",
      "import type { UserConfig } from 'vite';\nimport { defineConfig } from 'vite-plus';\nexport default defineConfig(() => ({ plugins: [] }) satisfies UserConfig);\n",
    ]) {
      expect(add(source), source).toBeUndefined();
    }
    for (const [imports, type] of [
      ["import type { UserConfig } from 'vite-plus';", 'UserConfig'],
      ["import { type UserConfig as Config } from 'vite-plus';", 'Config'],
      ["import type * as vp from 'vite-plus';", 'vp.UserConfig'],
    ]) {
      expect(add(satisfied(imports, type))).toBe(
        `${imports}\nexport default { ${fmt}plugins: [] } satisfies ${type};\n`,
      );
    }
    // A type assertion accepts the new key.
    expect(
      add(
        "import type { UserConfig } from 'vite';\nexport default { plugins: [] } as UserConfig;\n",
      ),
    ).toBe(
      `import type { UserConfig } from 'vite';\nexport default { ${fmt}plugins: [] } as UserConfig;\n`,
    );
  });

  it('keeps a config with other types that already ignores the file', () => {
    for (const source of [
      "import type { UserConfig } from 'vite';\nexport default { fmt: { ignorePatterns: ['env.d.ts'] } } satisfies UserConfig;\n",
      "import { defineConfig } from 'vite';\nexport default defineConfig({ fmt: { ignorePatterns: ['*.d.ts'] } });\n",
    ]) {
      expect(add(source)).toBe(source);
    }
  });

  it('tells a config whose types can reject fmt', () => {
    expect(needsVitePlusTypes('vite.config.ts', "import { defineConfig } from 'vite';\n")).toBe(
      true,
    );
    expect(
      needsVitePlusTypes(
        'vite.config.ts',
        "import type { UserConfig } from 'vite';\nexport default {} satisfies UserConfig;\n",
      ),
    ).toBe(true);
    for (const source of [
      "import { defineConfig } from 'vite-plus';\nexport default defineConfig({});\n",
      "import type { UserConfig } from 'vite-plus';\nexport default {} satisfies UserConfig;\n",
      'export default {};\n',
      // A `satisfies` that is not around the config object.
      "import { defineConfig } from 'vite-plus';\nconst port = 3000 satisfies number;\nexport default defineConfig({ server: { port } });\n",
    ]) {
      expect(needsVitePlusTypes('vite.config.ts', source), source).toBe(false);
    }
  });

  it('gives up on a fmt value that is not an object literal', () => {
    expect(add("import fmt from './fmt';\nexport default { fmt };\n")).toBeUndefined();
    expect(add('export default { fmt: { ignorePatterns: patterns } };\n')).toBeUndefined();
    // A spread can bring `ignorePatterns`, which a new key would replace.
    expect(add('export default { fmt: { ...base } };\n')).toBeUndefined();
    // A spread can bring `fmt`, which would replace the new key.
    expect(add('export default defineConfig({ ...base, plugins: [] });\n')).toBeUndefined();
    // A callback that returns one of two configs.
    expect(
      add(
        'export default defineConfig(({ mode }) => {\n  if (mode) return { plugins: [] };\n  return {};\n});\n',
      ),
    ).toBeUndefined();
  });
});

describe('ignoresFile', () => {
  it('lets the last matching pattern decide', () => {
    expect(ignoresFile(['env.d.ts'], 'env.d.ts')).toBe(true);
    expect(ignoresFile(['**/*.d.ts', '!env.d.ts'], 'env.d.ts')).toBe(false);
    expect(ignoresFile(['!env.d.ts', '*.d.ts'], 'env.d.ts')).toBe(true);
    expect(ignoresFile(['!fixtures/keep.ts'], 'env.d.ts')).toBe(false);
    expect(ignoresFile(['./env.d.ts'], 'env.d.ts')).toBe(false);
  });

  it('anchors a pattern with a slash to the root', () => {
    expect(ignoresFile(['/env.d.ts'], 'env.d.ts')).toBe(true);
    expect(ignoresFile(['env.d.ts'], 'types/env.d.ts')).toBe(true);
    expect(ignoresFile(['/env.d.ts'], 'types/env.d.ts')).toBe(false);
    expect(ignoresFile(['/*.d.ts'], 'types/env.d.ts')).toBe(false);
    expect(ignoresFile(['web/env.d.ts'], 'apps/web/env.d.ts')).toBe(false);
    expect(ignoresFile(['/apps/web/env.d.ts'], 'apps/web/env.d.ts')).toBe(true);
  });

  it('ignores the files in an ignored directory', () => {
    expect(ignoresFile(['types/'], 'types/env.d.ts')).toBe(true);
    expect(ignoresFile(['apps/web'], 'apps/web/env.d.ts')).toBe(true);
    expect(ignoresFile(['apps/*'], 'apps/web/env.d.ts')).toBe(true);
    expect(ignoresFile(['web'], 'apps/web/env.d.ts')).toBe(true);
    expect(ignoresFile(['/web'], 'apps/web/env.d.ts')).toBe(false);
    // A pattern that ends in `/` matches directories only.
    expect(ignoresFile(['env.d.ts/'], 'env.d.ts')).toBe(false);
  });

  it('reads no extglobs, like the formatter', () => {
    expect(ignoresFile(['@(env).d.ts'], 'env.d.ts')).toBe(false);
    expect(ignoresFile(['+(env).d.ts'], 'env.d.ts')).toBe(false);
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
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual({
      status: 'no-config',
      configFile: 'vite.config.ts',
      pattern: 'env.d.ts',
    });
    write('vite.config.ts', "import fmt from './fmt';\nexport default { fmt };\n");
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual({
      status: 'manual',
      configFile: 'vite.config.ts',
      pattern: 'env.d.ts',
    });
  });

  it('gives the reason for a config whose types can reject fmt', () => {
    const viteTypes =
      "import type { UserConfig } from 'vite';\n\nexport default {\n  plugins: [],\n} satisfies UserConfig;\n";
    write('vite.config.ts', viteTypes);
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual({
      status: 'manual',
      configFile: 'vite.config.ts',
      pattern: 'env.d.ts',
      reason: 'other-config-types',
    });
    expect(read('vite.config.ts')).toBe(viteTypes);
    write(
      'vite.config.ts',
      "import { defineConfig } from 'vite';\nexport default defineConfig({});\n",
    );
    expect(ignoreInFormatter(dir, 'env.d.ts')).toMatchObject({ reason: 'other-config-types' });
    // Another module can have the types of `vite-plus`, so the user only adds the pattern.
    write(
      'vite.config.ts',
      "import { defineConfig } from 'vp';\nexport default defineConfig({});\n",
    );
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual({
      status: 'manual',
      configFile: 'vite.config.ts',
      pattern: 'env.d.ts',
    });
    write('vite.config.ts', viteTypes);
    // The root config of a workspace has the same reason.
    const app = path.join(dir, 'apps/web');
    fs.mkdirSync(app, { recursive: true });
    expect(ignoreInFormatter(app, 'env.d.ts', app, dir)).toEqual({
      status: 'manual',
      configFile: path.join('..', '..', 'vite.config.ts'),
      pattern: 'apps/web/env.d.ts',
      reason: 'other-config-types',
    });
  });

  it('adds the path from the workspace root to the root config', () => {
    const packageConfig =
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  plugins: [],\n});\n";
    write(
      'vite.config.ts',
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  fmt: { singleQuote: true },\n});\n",
    );
    write('apps/web/vite.config.ts', packageConfig);
    const app = path.join(dir, 'apps/web');
    const configFile = path.join('..', '..', 'vite.config.ts');
    expect(ignoreInFormatter(app, 'env.d.ts', app, dir)).toEqual({ status: 'added', configFile });
    expect(read('vite.config.ts')).toBe(
      "import { defineConfig } from 'vite-plus';\n\nexport default defineConfig({\n  fmt: { ignorePatterns: ['apps/web/env.d.ts'], singleQuote: true },\n});\n",
    );
    // A `fmt` block there would replace the settings of the root in `vp fmt`.
    expect(read('apps/web/vite.config.ts')).toBe(packageConfig);
    write('vite.config.ts', "export default { fmt: { ignorePatterns: ['**/env.d.ts'] } };\n");
    expect(ignoreInFormatter(app, 'env.d.ts', app, dir)).toEqual({ status: 'present', configFile });
    write('vite.config.ts', "import fmt from './fmt';\nexport default { fmt };\n");
    expect(ignoreInFormatter(app, 'env.d.ts', app, dir)).toEqual({
      status: 'manual',
      configFile,
      pattern: 'apps/web/env.d.ts',
    });
  });

  it('edits the config of the project for a schema in a directory of it', () => {
    write('vite.config.ts', "export default { envDir: 'env' };\n");
    const env = path.join(dir, 'env');
    fs.mkdirSync(env);
    expect(ignoreInFormatter(env, 'env.d.ts', dir)).toEqual({
      status: 'added',
      configFile: path.join('..', 'vite.config.ts'),
    });
    expect(read('vite.config.ts')).toContain("fmt: { ignorePatterns: ['env/env.d.ts'] }");
  });

  it.each([
    ['the module', "import oxfmtConfig from './oxfmt.config.js';\n", 'oxfmtConfig'],
    ['the module without an extension', "import fmt from './oxfmt.config';\n", 'fmt'],
    [
      'a typed constant',
      "import oxfmtConfig from './oxfmt.config.ts';\nconst fmtConfig: OxfmtConfig = oxfmtConfig;\n",
      'fmtConfig',
    ],
    [
      'a spread',
      "import oxfmtConfig from './oxfmt.config.js';\n",
      '{ ...oxfmtConfig, semi: true }',
    ],
  ])('names the Oxfmt config that the Vite config imports through %s', (_, header, fmt) => {
    const viteConfig = `${header}export default { fmt: ${fmt} };\n`;
    write('vite.config.ts', viteConfig);
    write('oxfmt.config.ts', 'export default { semi: false };\n');
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual({
      status: 'imported',
      configFile: 'oxfmt.config.ts',
      pattern: 'env.d.ts',
    });
    write('oxfmt.config.ts', "export default { ignorePatterns: ['env.d.ts'] };\n");
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual({
      status: 'present',
      configFile: 'vite.config.ts',
    });
    expect(read('vite.config.ts')).toBe(viteConfig);
  });

  it('names the Oxfmt config that each return of the Vite config uses', () => {
    write(
      'vite.config.ts',
      "import { defineConfig } from 'vite-plus';\nimport fmt from './oxfmt.config.js';\nexport default defineConfig(({ command }) => {\n  if (command === 'serve') {\n    return { fmt, server: {} };\n  }\n  return { fmt, build: {} };\n});\n",
    );
    write('oxfmt.config.ts', 'export default { semi: false };\n');
    expect(ignoreInFormatter(dir, 'env.d.ts')).toMatchObject({
      status: 'imported',
      configFile: 'oxfmt.config.ts',
    });
  });

  it('asks the user about a config that does not import the Oxfmt config for fmt', () => {
    const manual = { status: 'manual', configFile: 'vite.config.ts', pattern: 'env.d.ts' };
    write('oxfmt.config.ts', "export default { ignorePatterns: ['env.d.ts'] };\n");
    write(
      'vite.config.ts',
      "import fmt from './config/oxfmt.config.js';\nexport default { fmt };\n",
    );
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual(manual);
    write('vite.config.ts', "import { fmt } from './oxfmt.config.js';\nexport default { fmt };\n");
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual(manual);
    write(
      'vite.config.ts',
      "import fmt from './oxfmt.config.js';\nexport default { fmt: { ...fmt, ignorePatterns: list } };\n",
    );
    expect(ignoreInFormatter(dir, 'env.d.ts')).toEqual(manual);
  });

  it('asks the user when the workspace root is unknown', () => {
    write('vite.config.ts', 'export default {};\n');
    expect(ignoreInFormatter(dir, 'env.d.ts', dir, null)).toEqual({ status: 'unknown-root' });
    expect(read('vite.config.ts')).toBe('export default {};\n');
  });

  it('leaves out a file outside the root, which the formatter does not look at', () => {
    // The formatter fails on a `..` pattern.
    write('vite.config.ts', 'export default {};\n');
    expect(ignoreInFormatter(dir, '../shared/env.d.ts')).toEqual({ status: 'outside-root' });
    expect(ignoreInFormatter(dir, path.join(os.tmpdir(), 'env.d.ts'))).toEqual({
      status: 'outside-root',
    });
    expect(read('vite.config.ts')).toBe('export default {};\n');
  });
});

describe('missingOxfmtIgnore', () => {
  it.each([
    ['.oxfmtrc.json', (patterns: string) => `{ "semi": false${patterns && `, ${patterns}`} }`],
    [
      '.oxfmtrc.jsonc',
      (patterns: string) => `{\n  // The style\n  "semi": false,\n  ${patterns}\n}`,
    ],
    ['oxfmt.config.ts', (patterns: string) => `export default { semi: false, ${patterns} };\n`],
    ['oxfmt.config.mts', (patterns: string) => `export default { semi: false, ${patterns} };\n`],
  ])('finds the entry that %s needs', (configFile, print) => {
    write(configFile, print(''));
    expect(missingOxfmtIgnore(dir, 'env.d.ts')).toEqual({ configFile, pattern: 'env.d.ts' });
    write(configFile, print('"ignorePatterns": ["dist/**"]'));
    expect(missingOxfmtIgnore(dir, 'env.d.ts')).toEqual({ configFile, pattern: 'env.d.ts' });
    write(configFile, print('"ignorePatterns": ["dist/**", "*.d.ts"]'));
    expect(missingOxfmtIgnore(dir, 'env.d.ts')).toBeUndefined();
  });

  it('has nothing to say about a project without such a config', () => {
    write('vite.config.ts', 'export default {};\n');
    expect(missingOxfmtIgnore(dir, 'env.d.ts')).toBeUndefined();
  });

  it('uses the nearest config, as oxfmt does', () => {
    const app = path.join(dir, 'apps/web');
    fs.mkdirSync(app, { recursive: true });
    write('.oxfmtrc.json', '{}');
    expect(missingOxfmtIgnore(app, 'types/env.d.ts')).toEqual({
      configFile: '../../.oxfmtrc.json',
      pattern: 'apps/web/types/env.d.ts',
    });
    write('apps/web/.oxfmtrc.json', '{}');
    expect(missingOxfmtIgnore(app, 'types/env.d.ts')).toEqual({
      configFile: '.oxfmtrc.json',
      pattern: 'types/env.d.ts',
    });
    expect(missingOxfmtIgnore(app, '../../shared/env.d.ts')).toEqual({
      configFile: '../../.oxfmtrc.json',
      pattern: 'shared/env.d.ts',
    });
  });
});
