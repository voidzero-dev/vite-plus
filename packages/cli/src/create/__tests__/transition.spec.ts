import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  changesOutside,
  findInstalledPackage,
  installedGenerators,
  parseGitStatus,
  parseTreeChanges,
  readLineEndings,
  repositoryId,
  resolveInstalledGenerator,
  restoreChanges,
  snapshotTree,
  treeChanges,
  withGitConfig,
} from '../transition.ts';

interface TestPackageJson {
  name: string;
  version?: string;
  description?: string;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function writePackage(dir: string, pkg: TestPackageJson) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
}

function generator(name: string): TestPackageJson {
  return {
    name,
    version: '1.2.0',
    description: `${name} generator`,
    bin: { [name]: './bin/index.js' },
    dependencies: { bingo: '^0.16.0' },
  };
}

/**
 * A workspace with generators in node_modules:
 * - `@scope/gen` and `create-foo` (Bingo, with a bin) at the root
 * - `ts-gen` (Bingo, with a TypeScript bin) at the root
 * - `lib` (no Bingo) and `nobin` (Bingo, no bin) at the root
 * - `local-gen` (Bingo) only in packages/web
 * - `outside-gen` (Bingo) in the parent of the root
 */
function createInstalledWorkspace() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-installed-'));
  const root = path.join(parent, 'repo');
  writePackage(root, {
    name: 'repo',
    devDependencies: {
      '@scope/gen': '1.2.0',
      'ts-gen': '1.0.0',
      lib: '1.0.0',
      nobin: '1.0.0',
      missing: '1.0.0',
    },
  });
  writePackage(path.join(root, 'node_modules/@scope/gen'), generator('@scope/gen'));
  const tsGen = path.join(root, 'node_modules/ts-gen');
  writePackage(tsGen, { ...generator('ts-gen'), bin: { 'ts-gen': './bin/index.ts' } });
  fs.mkdirSync(path.join(tsGen, 'bin'));
  fs.writeFileSync(path.join(tsGen, 'bin/index.ts'), '');
  writePackage(path.join(root, 'node_modules/create-foo'), generator('create-foo'));
  writePackage(path.join(root, 'node_modules/lib'), { name: 'lib', version: '1.0.0' });
  writePackage(path.join(root, 'node_modules/nobin'), {
    name: 'nobin',
    dependencies: { bingo: '^0.16.0' },
  });
  writePackage(path.join(root, 'packages/web'), { name: 'web' });
  writePackage(path.join(root, 'packages/web/node_modules/local-gen'), generator('local-gen'));
  writePackage(path.join(parent, 'node_modules/outside-gen'), generator('outside-gen'));
  return { parent, root, web: path.join(root, 'packages/web') };
}

function gitIn(dir: string, args: Array<string>) {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.name=vp',
      '-c',
      'user.email=vp@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd: dir, encoding: 'utf8' },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe('parseGitStatus', () => {
  it('parses NUL-separated porcelain entries', () => {
    const output = [
      ' M package.json',
      '?? .vscode/extensions.json',
      ' D old config.json',
      'R  tsconfig.base.json',
      'tsconfig.json',
      '',
    ].join('\0');

    expect(parseGitStatus(output)).toEqual([
      { code: ' M', path: 'package.json' },
      { code: '??', path: '.vscode/extensions.json' },
      { code: ' D', path: 'old config.json' },
      { code: 'R ', path: 'tsconfig.base.json', originalPath: 'tsconfig.json' },
    ]);
  });

  it('returns no entries for a clean tree', () => {
    expect(parseGitStatus('')).toEqual([]);
  });
});

describe('parseTreeChanges', () => {
  it('parses NUL-separated diff-tree name-status entries', () => {
    const output = [
      'M',
      'package.json',
      'A',
      '.vscode/extensions.json',
      'D',
      'old config.json',
      '',
    ].join('\0');

    expect(parseTreeChanges(output)).toEqual([
      { status: 'M', path: 'package.json' },
      { status: 'A', path: '.vscode/extensions.json' },
      { status: 'D', path: 'old config.json' },
    ]);
  });

  it('returns no changes for identical trees', () => {
    expect(parseTreeChanges('')).toEqual([]);
  });
});

describe('withGitConfig', () => {
  it('appends to git config entries from the environment', () => {
    expect(withGitConfig({ PATH: '/bin' }, 'core.hooksPath', '/tmp/hooks')).toEqual({
      PATH: '/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/tmp/hooks',
    });
    expect(
      withGitConfig(
        { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'test' },
        'core.hooksPath',
        '/tmp/hooks',
      ),
    ).toMatchObject({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: '/tmp/hooks',
    });
  });
});

describe('installed generators', () => {
  it('finds packages from the start directories up to the workspace root only', () => {
    const { parent, root, web } = createInstalledWorkspace();
    try {
      expect(findInstalledPackage(root, [web], 'local-gen')).toBe(
        path.join(web, 'node_modules/local-gen'),
      );
      expect(findInstalledPackage(root, [web], '@scope/gen')).toBe(
        path.join(root, 'node_modules/@scope/gen'),
      );
      expect(findInstalledPackage(root, [root], 'local-gen')).toBeUndefined();
      expect(findInstalledPackage(root, [root, web], 'outside-gen')).toBeUndefined();
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('lists the Bingo generators with a JavaScript bin among the root dependencies', () => {
    const { parent, root } = createInstalledWorkspace();
    try {
      expect(installedGenerators(root)).toEqual([
        {
          name: '@scope/gen',
          description: '@scope/gen generator',
          dir: path.join(root, 'node_modules/@scope/gen'),
        },
      ]);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('resolves a package name, then its create- form', () => {
    const { parent, root, web } = createInstalledWorkspace();
    try {
      expect(resolveInstalledGenerator(root, [root], '@scope/gen')).toEqual({
        name: '@scope/gen@1.2.0',
        specifier: './node_modules/@scope/gen',
        dir: path.join(root, 'node_modules/@scope/gen'),
        installed: true,
      });
      expect(resolveInstalledGenerator(root, [root], 'foo')).toEqual({
        name: 'create-foo@1.2.0',
        specifier: './node_modules/create-foo',
        dir: path.join(root, 'node_modules/create-foo'),
        installed: true,
      });
      // The name resolves, so the transition can explain why the bin cannot run.
      expect(resolveInstalledGenerator(root, [root], 'ts-gen')).toMatchObject({
        name: 'ts-gen@1.2.0',
        typeScriptBin: true,
      });
      expect(resolveInstalledGenerator(root, [web, root], 'local-gen')).toMatchObject({
        specifier: './packages/web/node_modules/local-gen',
      });
      expect(resolveInstalledGenerator(root, [root], 'lib')).toEqual({ notGenerator: 'lib' });
      expect(resolveInstalledGenerator(root, [root], 'missing')).toBeUndefined();
      expect(resolveInstalledGenerator(root, [root], '@scope:gen')).toBeUndefined();
      expect(resolveInstalledGenerator(root, [root], '@scope/gen@1.2.0')).toBeUndefined();
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('repositoryId', () => {
  it.each([
    ['acme/app', 'acme/app'],
    ['github:acme/app', 'acme/app'],
    ['gitlab:acme/app#main', 'acme/app'],
    ['https://github.com/acme/app', 'acme/app'],
    ['git+https://github.com/Acme/App.git', 'acme/app'],
    ['git+ssh://git@github.com/acme/app.git', 'acme/app'],
    ['git@github.com:acme/app.git', 'acme/app'],
    ['git://github.com/acme/app.git#v1.0.0', 'acme/app'],
  ])('reads the owner and the name of %s', (url, expected) => {
    expect(repositoryId(url)).toBe(expected);
    expect(repositoryId({ type: 'git', url, directory: 'packages/app' })).toBe(expected);
  });

  it.each([undefined, '', 'gist:11081aaa281', 'https://example.com', { type: 'git' }, 42])(
    'returns undefined for %j',
    (repository) => {
      expect(repositoryId(repository)).toBeUndefined();
    },
  );
});

describe('changesOutside', () => {
  it('returns the changes outside the target directory', () => {
    const gitRoot = path.join(os.tmpdir(), 'repo');
    const changes = [
      { status: 'M', path: 'packages/web/tsconfig.json' },
      { status: 'A', path: 'packages/web-extra/index.ts' },
      { status: 'M', path: '.editorconfig' },
    ];
    expect(changesOutside(gitRoot, path.join(gitRoot, 'packages/web'), changes)).toEqual([
      { status: 'A', path: 'packages/web-extra/index.ts' },
      { status: 'M', path: '.editorconfig' },
    ]);
    expect(changesOutside(gitRoot, gitRoot, changes)).toEqual([]);
  });
});

describe('tree snapshots', () => {
  it('detect and restore generator changes on top of uncommitted edits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-snapshot-'));
    try {
      gitIn(dir, ['init', '-q']);
      // Windows runners set core.autocrlf, which checks files out with CRLF.
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}\n');
      fs.writeFileSync(path.join(dir, 'removed.txt'), 'keep\n');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-qm', 'init']);
      // Uncommitted edits, as with --allow-dirty.
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "dirty": true }\n');
      fs.writeFileSync(path.join(dir, 'notes.md'), 'draft\n');

      const before = await snapshotTree(dir);
      // The generator overwrites a dirty file, adds a nested file, and deletes a file.
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "generated": true }\n');
      fs.mkdirSync(path.join(dir, '.vscode/nested'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.vscode/nested/settings.json'), '{}\n');
      fs.rmSync(path.join(dir, 'removed.txt'));
      const after = await snapshotTree(dir);

      const changes = await treeChanges(dir, before, after);
      expect(changes).toEqual([
        { status: 'A', path: '.vscode/nested/settings.json' },
        { status: 'D', path: 'removed.txt' },
        { status: 'M', path: 'tsconfig.json' },
      ]);

      await restoreChanges(dir, before, changes);
      expect(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf8')).toBe('{ "dirty": true }\n');
      expect(fs.readFileSync(path.join(dir, 'notes.md'), 'utf8')).toBe('draft\n');
      expect(fs.readFileSync(path.join(dir, 'removed.txt'), 'utf8')).toBe('keep\n');
      expect(fs.existsSync(path.join(dir, '.vscode'))).toBe(false);
      // The snapshots leave the real index unchanged.
      expect(gitIn(dir, ['status', '--porcelain'])).toBe(' M tsconfig.json\n?? notes.md\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each<{ autocrlf: string; files: Record<string, string> }>([
    {
      autocrlf: 'true',
      // `vp fmt` writes LF; a git checkout writes CRLF.
      files: { 'formatted.json': '{\n  "a": 1\n}\n', 'checked-out.txt': 'a\r\nb\r\n' },
    },
    {
      autocrlf: 'input',
      // git stores LF and checks out LF, but this file keeps CRLF in the work tree.
      files: { 'windows.txt': 'a\r\nb\r\n' },
    },
  ])(
    'restore the line endings of each file with core.autocrlf=$autocrlf',
    async ({ autocrlf, files }) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-eol-'));
      try {
        gitIn(dir, ['init', '-q']);
        gitIn(dir, ['config', 'core.autocrlf', autocrlf]);
        for (const [name, content] of Object.entries(files)) {
          fs.writeFileSync(path.join(dir, name), content.replaceAll('\r\n', '\n'));
        }
        gitIn(dir, ['add', '-A']);
        gitIn(dir, ['commit', '-qm', 'init']);
        for (const [name, content] of Object.entries(files)) {
          fs.writeFileSync(path.join(dir, name), content);
        }
        // Refresh the index for the new work tree files. The blobs stay the same.
        gitIn(dir, ['add', '-A']);
        expect(gitIn(dir, ['status', '--porcelain'])).toBe('');

        const lineEndings = await readLineEndings(dir);
        const before = await snapshotTree(dir);
        for (const name of Object.keys(files)) {
          fs.writeFileSync(path.join(dir, name), 'generated\n');
        }
        const changes = await treeChanges(dir, before, await snapshotTree(dir));
        await restoreChanges(dir, before, changes, lineEndings);

        for (const [name, content] of Object.entries(files)) {
          expect(fs.readFileSync(path.join(dir, name), 'latin1')).toBe(content);
        }
        expect(gitIn(dir, ['status', '--porcelain'])).toBe('');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
