import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { replaceNode10ModuleResolution } from '../migrator/tsconfig.ts';
import { createMigrationReport } from '../report.ts';

describe('replaceNode10ModuleResolution', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'module-resolution-'));
    write('package.json', '{}');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, content: string): void {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }

  function read(file: string): string {
    return fs.readFileSync(path.join(root, file), 'utf8');
  }

  function migrate(packages: Array<string> = [], report = createMigrationReport()): Array<string> {
    replaceNode10ModuleResolution(
      { rootDir: root, packages: packages.map((dir) => ({ name: dir, path: dir })) },
      report,
    );
    return report.warnings;
  }

  const esConfig = '{ "compilerOptions": { "module": "ESNext", "moduleResolution": "node" } }';
  const bundlerConfig = esConfig.replace('"node"', '"bundler"');

  it('changes only the value and keeps comments', () => {
    const before = `{
  "compilerOptions": {
    "module": "esnext", // for Vite
    "moduleResolution": "node", /* legacy */
    "strict": true,
  }
}
`;
    write('tsconfig.json', before);
    expect(migrate()).toEqual([]);
    expect(read('tsconfig.json')).toBe(before.replace('"node"', '"bundler"'));
  });

  it.each([
    ['ES6', 'Node'],
    ['es2022', 'node10'],
    ['preserve', 'node'],
  ])('changes module %s with moduleResolution %s', (module, moduleResolution) => {
    write('tsconfig.json', JSON.stringify({ compilerOptions: { module, moduleResolution } }));
    expect(migrate()).toEqual([]);
    expect(JSON.parse(read('tsconfig.json'))).toEqual({
      compilerOptions: { module, moduleResolution: 'bundler' },
    });
  });

  it.each(['bundler', 'nodenext', 'classic'])('ignores moduleResolution %s', (moduleResolution) => {
    const config = JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution } });
    write('tsconfig.json', config);
    expect(migrate()).toEqual([]);
    expect(read('tsconfig.json')).toBe(config);
  });

  it.each([
    ['CommonJS', '{ "compilerOptions": { "module": "commonjs", "moduleResolution": "node" } }'],
    ['no module', '{ "compilerOptions": { "moduleResolution": "node" } }'],
  ])('warns and keeps the option with %s', (_, config) => {
    write('tsconfig.json', config);
    expect(migrate()).toEqual([
      expect.stringContaining('tsconfig.json uses `moduleResolution: "node"`'),
    ]);
    expect(read('tsconfig.json')).toBe(config);
  });

  it.each(['tsconfig.cjs.json', 'server/tsconfig.json', 'tools/build.json'])(
    'keeps the option when %s extends the config with CommonJS',
    (file) => {
      write('tsconfig.json', esConfig);
      write('tools/tsconfig.json', '{ "files": [], "references": [{ "path": "./build.json" }] }');
      write('strict.json', '{ "compilerOptions": { "module": "CommonJS" } }');
      write(file, JSON.stringify({ extends: [root + '/tsconfig.json', root + '/strict.json'] }));
      expect(migrate()).toHaveLength(1);
      expect(read('tsconfig.json')).toBe(esConfig);
    },
  );

  it.each([
    ['.storybook/tsconfig.json', undefined],
    ['build/cjs.json', 'tsc -p build/cjs.json'],
    ['build config/cjs.json', 'vue-tsc --noEmit --project "build config/cjs.json"'],
    ['build/cjs.json', 'pnpm exec tsc -p build/cjs.json && echo done'],
    ['build/cjs.json', 'tsc -b build/cjs.json'],
    ['build/cjs.json', 'tsc --build build/esm.json build/cjs.json --force'],
  ])('keeps the option for a CommonJS config in %s (script: %s)', (file, build) => {
    write('package.json', JSON.stringify({ scripts: { build } }));
    write('tsconfig.json', esConfig);
    write(
      file,
      JSON.stringify({ extends: '../tsconfig.json', compilerOptions: { module: 'CommonJS' } }),
    );
    expect(migrate()).toHaveLength(1);
    expect(read('tsconfig.json')).toBe(esConfig);
  });

  it('keeps the option in a base without a module that a script selects', () => {
    const config = '{ "compilerOptions": { "moduleResolution": "node" } }';
    write('package.json', '{ "scripts": { "build": "tsc -p tsconfig.base.json" } }');
    write('tsconfig.base.json', config);
    write(
      'tsconfig.json',
      '{ "extends": "./tsconfig.base.json", "compilerOptions": { "module": "ESNext" } }',
    );
    expect(migrate()).toHaveLength(1);
    expect(read('tsconfig.base.json')).toBe(config);
  });

  it.each([
    ['TypeScript 4', '4.9.5', 'tsc -p ../../tsconfig.build.json'],
    ['a CommonJS script', '5.9.3', 'tsc -p ../../tsconfig.build.json --module commonjs'],
  ])('keeps the option in a root config that a package uses with %s', (_, version, build) => {
    write('tsconfig.build.json', esConfig);
    write('packages/a/package.json', JSON.stringify({ scripts: { build } }));
    write(
      'packages/a/node_modules/typescript/package.json',
      JSON.stringify({ name: 'typescript', version }),
    );
    expect(migrate(['packages/a'])).toHaveLength(1);
    expect(read('tsconfig.build.json')).toBe(esConfig);
  });

  it('ignores a script path that cannot be read', () => {
    write('package.json', '{ "scripts": { "build": "tsc -p loop.json" } }');
    write('tsconfig.json', esConfig);
    fs.symlinkSync('loop.json', path.join(root, 'loop.json'));
    expect(migrate()).toEqual([]);
    expect(read('tsconfig.json')).toBe(bundlerConfig);
  });

  it.each(['build/esm.json', '.nuxt/tsconfig.json'])('leaves %s alone', (file) => {
    write('package.json', JSON.stringify({ scripts: { build: `tsc -p ${file}` } }));
    write(file, esConfig);
    expect(migrate()).toEqual([]);
    expect(read(file)).toBe(esConfig);
  });

  it('keeps the option when a config inherits a CommonJS ts-node override', () => {
    write('tsconfig.json', esConfig);
    write('ts-node.json', '{ "ts-node": { "compilerOptions": { "module": "CommonJS" } } }');
    write('tsconfig.scripts.json', '{ "extends": ["./tsconfig.json", "./ts-node.json"] }');
    expect(migrate()).toHaveLength(1);
    expect(read('tsconfig.json')).toBe(esConfig);
  });

  it('changes a config with an inherited target and a base that leaves the module open', () => {
    write('strict.json', '{ "compilerOptions": { "target": "ES2022" } }');
    write(
      'tsconfig.json',
      '{ "extends": "./strict.json", "compilerOptions": { "moduleResolution": "node" } }',
    );
    write('tsconfig.base.json', '{ "compilerOptions": { "moduleResolution": "node" } }');
    write(
      'src/tsconfig.json',
      '{ "extends": "../tsconfig.base.json", "compilerOptions": { "module": "ESNext" } }',
    );
    expect(migrate()).toEqual([]);
    expect(read('tsconfig.json')).toContain('"bundler"');
    expect(read('tsconfig.base.json')).toContain('"bundler"');
  });

  it.each(['tsconfig.json', 'tsconfig.build.json'])(
    'keeps a base when %s extends it and defaults to CommonJS',
    (file) => {
      const base = '{ "compilerOptions": { "moduleResolution": "node" } }';
      write('tsconfig.base.json', base);
      write(file, '{ "extends": "./tsconfig.base.json" }');
      write(
        'tsconfig.esm.json',
        '{ "extends": "./tsconfig.base.json", "compilerOptions": { "module": "ESNext" } }',
      );
      expect(migrate()).toHaveLength(1);
      expect(read('tsconfig.base.json')).toBe(base);
    },
  );

  it('checks the configs that extend a symlink to the file', () => {
    write('tsconfig.json', esConfig);
    fs.symlinkSync(path.join(root, 'tsconfig.json'), path.join(root, 'tsconfig.link.json'));
    write(
      'tsconfig.cjs.json',
      '{ "extends": "./tsconfig.link.json", "compilerOptions": { "module": "CommonJS" } }',
    );
    expect(migrate()).toHaveLength(1);
    expect(read('tsconfig.json')).toBe(esConfig);
  });

  it('ignores an unreadable package.json next to a fixture', () => {
    write('tsconfig.json', esConfig);
    write('fixtures/broken/package.json', '{ "name":');
    write('fixtures/broken/tsconfig.json', esConfig);
    expect(migrate()).toEqual([]);
    expect(read('tsconfig.json')).toBe(bundlerConfig);
  });

  it('leaves files of other projects alone', () => {
    write('node_modules/base/package.json', '{}');
    write('node_modules/base/tsconfig.json', esConfig);
    write('shared.json', esConfig);
    write('app/package.json', '{}');
    write('app/tsconfig.json', '{ "extends": "../node_modules/base/tsconfig.json" }');
    fs.symlinkSync(path.join(root, 'shared.json'), path.join(root, 'app/tsconfig.build.json'));
    write('example/package.json', '{}');
    write('example/tsconfig.json', esConfig);
    expect(migrate(['app'])).toEqual([]);
    expect(read('node_modules/base/tsconfig.json')).toBe(esConfig);
    expect(read('shared.json')).toBe(esConfig);
    expect(read('example/tsconfig.json')).toBe(esConfig);
  });

  it.each([
    'tsc --module commonjs --outDir lib',
    'tsc -m "CommonJS"',
    'tsc -m commonjs || echo --moduleResolution',
    `TS_NODE_COMPILER_OPTIONS='{"module":"commonjs"}' ts-node src/seed.ts`,
  ])('keeps the option for the script %s', (build) => {
    write('package.json', JSON.stringify({ scripts: { build } }));
    write('tsconfig.json', esConfig);
    expect(migrate()).toHaveLength(1);
    expect(read('tsconfig.json')).toBe(esConfig);
  });

  it.each(['tsc --module ESNext', 'tsc --module commonjs --moduleResolution node --noEmit'])(
    'changes the option with the script %s',
    (build) => {
      write('package.json', JSON.stringify({ scripts: { build } }));
      write('tsconfig.json', esConfig);
      expect(migrate()).toEqual([]);
      expect(read('tsconfig.json')).toBe(bundlerConfig);
    },
  );

  it.each([
    ['4.9.5', esConfig, 1],
    ['5.0.4', bundlerConfig, 0],
  ])('checks for TypeScript %s', (version, expected, warnings) => {
    write('node_modules/typescript/package.json', JSON.stringify({ name: 'typescript', version }));
    write('tsconfig.json', esConfig);
    expect(migrate()).toHaveLength(warnings);
    expect(read('tsconfig.json')).toBe(expected);
  });

  it('keeps the option when the root has TypeScript 4', () => {
    write('node_modules/typescript/package.json', '{ "name": "typescript", "version": "4.9.5" }');
    const version5 = '{ "name": "typescript", "version": "5.9.3" }';
    write('packages/a/node_modules/typescript/package.json', version5);
    write('packages/a/package.json', '{}');
    write('packages/a/tsconfig.json', esConfig);
    expect(migrate(['packages/a'])).toHaveLength(1);
    expect(read('packages/a/tsconfig.json')).toBe(esConfig);
  });

  it('keeps a shared base only for the packages that build CommonJS', () => {
    write('tsconfig.json', esConfig);
    write('tsconfig.base.json', esConfig);
    write('packages/a/package.json', '{}');
    write(
      'packages/a/tsconfig.json',
      '{ "extends": "../../tsconfig.base", "compilerOptions": { "module": "CommonJS" } }',
    );
    write('packages/b/package.json', '{ "scripts": { "build": "tsc -m commonjs" } }');
    write('packages/b/tsconfig.json', esConfig);
    expect(migrate(['packages/a', 'packages/b'])).toHaveLength(2);
    expect(read('tsconfig.json')).toBe(bundlerConfig);
    expect(read('tsconfig.base.json')).toBe(esConfig);
    expect(read('packages/b/tsconfig.json')).toBe(esConfig);
  });

  it('keeps the option in a package that a root script builds as CommonJS', () => {
    write('package.json', '{ "scripts": { "build": "tsc -p packages/a -m commonjs" } }');
    write('packages/a/package.json', '{}');
    write('packages/a/tsconfig.json', esConfig);
    expect(migrate(['packages/a'])).toHaveLength(1);
    expect(read('packages/a/tsconfig.json')).toBe(esConfig);
  });

  it('counts one change when the workspace lists its root', () => {
    write('tsconfig.json', esConfig);
    const report = createMigrationReport();
    migrate(['.'], report);
    expect(report.removedConfigCount).toBe(1);
  });
});
