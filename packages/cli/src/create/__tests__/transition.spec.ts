import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { discoverWorkspacePackages } from '../../utils/workspace.ts';
import {
  changesHeading,
  changesOutside,
  checkTargetRepository,
  findInstalledPackage,
  installedGenerators,
  parseGitStatus,
  parseTreeChanges,
  readLineEndings,
  repositoryId,
  resolveInstalledGenerator,
  restoreChanges,
  snapshotRun,
  targetChoices,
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
      { code: 'R ', path: 'tsconfig.base.json' },
    ]);
  });

  it('skips the source path of an unstaged rename or copy', () => {
    const output = [
      ' R after.txt',
      'before.txt',
      ' C copy.txt',
      'original.txt',
      ' M package.json',
      '',
    ].join('\0');

    expect(parseGitStatus(output)).toEqual([
      { code: ' R', path: 'after.txt' },
      { code: ' C', path: 'copy.txt' },
      { code: ' M', path: 'package.json' },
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
    expect(withGitConfig({ PATH: '/bin' }, { 'core.hooksPath': '/tmp/hooks' })).toEqual({
      PATH: '/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/tmp/hooks',
    });
    expect(
      withGitConfig(
        { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'test' },
        { 'core.hooksPath': '/tmp/hooks', 'status.showUntrackedFiles': 'no' },
      ),
    ).toMatchObject({
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: '/tmp/hooks',
      GIT_CONFIG_KEY_2: 'status.showUntrackedFiles',
      GIT_CONFIG_VALUE_2: 'no',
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

  it('lists the generators of the target package and prefers its installed copies', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-target-'));
    const root = path.join(parent, 'repo');
    const web = path.join(root, 'packages/web');
    try {
      writePackage(root, { name: 'repo', devDependencies: { '@scope/gen': '1.0.0' } });
      writePackage(path.join(root, 'node_modules/@scope/gen'), generator('@scope/gen'));
      writePackage(web, {
        name: 'web',
        devDependencies: { '@scope/gen': '2.0.0', 'web-gen': '1.0.0' },
      });
      writePackage(path.join(web, 'node_modules/@scope/gen'), generator('@scope/gen'));
      writePackage(path.join(web, 'node_modules/web-gen'), generator('web-gen'));

      expect(installedGenerators(root, web)).toEqual([
        {
          name: '@scope/gen',
          description: '@scope/gen generator',
          dir: path.join(web, 'node_modules/@scope/gen'),
        },
        {
          name: 'web-gen',
          description: 'web-gen generator',
          dir: path.join(web, 'node_modules/web-gen'),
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
        installed: true,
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

describe('changesHeading', () => {
  it('counts the changes of each kind when more than one file changed', () => {
    expect(changesHeading([{ status: 'M', path: 'tsconfig.json' }])).toBe('1 file changed');
    expect(
      changesHeading([
        { status: 'M', path: 'a' },
        { status: 'A', path: 'b' },
        { status: 'D', path: 'c' },
        { status: 'M', path: 'd' },
        { status: 'T', path: 'e' },
      ]),
    ).toBe('5 files changed (1 added, 2 modified, 1 deleted, 1 type changed)');
    expect(
      changesHeading([
        { status: 'M', path: 'a' },
        { status: 'M', path: 'b' },
      ]),
    ).toBe('2 files changed (2 modified)');
  });
});

describe('targetChoices', () => {
  it.each([
    ['.', ['.', 'packages/*']],
    ['./', ['./', 'packages/*']],
    ['no root pattern', ['packages/*']],
  ])('lists the workspace root once with %s', (_, patterns) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-targets-'));
    writePackage(root, { name: 'repo' });
    writePackage(path.join(root, 'packages/web'), { name: 'web' });
    const choices = targetChoices({
      rootDir: root,
      packages: discoverWorkspacePackages(patterns, root),
    });
    expect(choices).toEqual([
      { value: path.join(root, 'packages/web'), label: 'packages/web', hint: 'web' },
      { value: root, label: '.', hint: 'the workspace root package' },
    ]);
    // The root choice updates the same package as `--directory .`.
    expect(choices[1].value).toBe(path.resolve(root, '.'));
  });
});

describe('checkTargetRepository', () => {
  it('rejects a target in a nested git repository or behind a link to another checkout', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-target-repo-'));
    const root = path.join(parent, 'repo');
    const other = path.join(parent, 'other');
    try {
      writePackage(path.join(root, 'packages/app'), { name: 'app' });
      gitIn(root, ['init', '-q']);
      writePackage(path.join(root, 'packages/nested'), { name: 'nested' });
      gitIn(path.join(root, 'packages/nested'), ['init', '-q']);
      writePackage(other, { name: 'other' });
      gitIn(other, ['init', '-q']);
      // A junction needs no extra rights on Windows; other platforms ignore the type.
      fs.symlinkSync(other, path.join(root, 'packages/linked'), 'junction');

      expect(await checkTargetRepository(root, path.join(root, 'packages/app'))).toBeUndefined();
      expect(await checkTargetRepository(root, path.join(root, 'packages/nested'))).toMatch(
        /another git repository/,
      );
      expect(await checkTargetRepository(root, path.join(root, 'packages/linked'))).toMatch(
        /another git repository/,
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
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

      const snapshot = await snapshotRun(dir);
      try {
        // The generator overwrites a dirty file, adds a nested file, and deletes a file.
        fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "generated": true }\n');
        fs.mkdirSync(path.join(dir, '.vscode/nested'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.vscode/nested/settings.json'), '{}\n');
        fs.rmSync(path.join(dir, 'removed.txt'));

        const { changes } = await snapshot.compare();
        expect(changes).toEqual([
          { status: 'A', path: '.vscode/nested/settings.json' },
          { status: 'D', path: 'removed.txt' },
          { status: 'M', path: 'tsconfig.json' },
        ]);

        await restoreChanges(dir, snapshot.before, changes);
      } finally {
        snapshot.dispose();
      }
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

  it('keep a file that .gitignore excluded before the run out of the changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-ignored-'));
    try {
      gitIn(dir, ['init', '-q']);
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      fs.writeFileSync(path.join(dir, '.gitignore'), '.env.local\n*.secret\ncache/\n');
      fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-qm', 'init']);
      fs.writeFileSync(path.join(dir, '.env.local'), 'SECRET=1\n');
      // A name with characters that .gitignore patterns treat as wildcards.
      fs.writeFileSync(path.join(dir, 'notes [draft] !#.secret'), 'SECRET=2\n');
      fs.mkdirSync(path.join(dir, 'cache'));
      fs.writeFileSync(path.join(dir, 'cache/data.bin'), 'cache\n');

      const lineEndings = await readLineEndings(dir);
      const snapshot = await snapshotRun(dir);
      try {
        // The generator removes the ignore rules, writes a file, and adds a file
        // to the ignored directory.
        fs.writeFileSync(path.join(dir, '.gitignore'), '');
        fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}\n');
        fs.writeFileSync(path.join(dir, 'cache/new.bin'), 'new\n');
        // The file that .gitignore excluded before the run is not added.
        const { changes } = await snapshot.compare();
        expect(changes).toEqual([
          { status: 'M', path: '.gitignore' },
          { status: 'A', path: 'tsconfig.json' },
        ]);

        await restoreChanges(dir, snapshot.before, changes, lineEndings);
      } finally {
        snapshot.dispose();
      }
      expect(fs.readFileSync(path.join(dir, '.env.local'), 'latin1')).toBe('SECRET=1\n');
      expect(fs.readFileSync(path.join(dir, 'notes [draft] !#.secret'), 'latin1')).toBe(
        'SECRET=2\n',
      );
      expect(fs.readFileSync(path.join(dir, 'cache/data.bin'), 'latin1')).toBe('cache\n');
      expect(fs.readFileSync(path.join(dir, '.gitignore'), 'latin1')).toBe(
        '.env.local\n*.secret\ncache/\n',
      );
      expect(fs.existsSync(path.join(dir, 'tsconfig.json'))).toBe(false);
      expect(gitIn(dir, ['status', '--porcelain'])).toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keep comparing an untracked file that the generator adds to .gitignore', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-newly-ignored-'));
    try {
      gitIn(dir, ['init', '-q']);
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-qm', 'init']);
      // An uncommitted file, as with --allow-dirty.
      fs.writeFileSync(path.join(dir, 'notes.md'), 'draft\n');

      const snapshot = await snapshotRun(dir);
      try {
        fs.writeFileSync(path.join(dir, '.gitignore'), 'notes.md\n');
        expect((await snapshot.compare()).changes).toEqual([{ status: 'A', path: '.gitignore' }]);
      } finally {
        snapshot.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restores a new file the generator also adds to .gitignore without storing its contents', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-new-file-'));
    try {
      gitIn(dir, ['init', '-q']);
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      const ignore = path.join(dir, '.gitignore');
      fs.writeFileSync(ignore, 'node_modules/\n');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-qm', 'init']);

      const snapshot = await snapshotRun(dir);
      try {
        const generated = path.join(dir, 'generated.txt');
        fs.writeFileSync(generated, 'private output\n');
        fs.appendFileSync(ignore, 'generated.txt\n');
        const { changes } = await snapshot.compare();
        expect(changes).toEqual([
          { status: 'M', path: '.gitignore' },
          { status: 'A', path: 'generated.txt', newlyIgnored: true },
        ]);
        const secondComparison = await snapshot.compare();
        expect(secondComparison.changes).toEqual(changes);
        const hash = gitIn(dir, ['hash-object', 'generated.txt']).trim();
        expect(
          gitIn(dir, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']),
        ).not.toContain(hash);
        await restoreChanges(dir, snapshot.before, secondComparison.changes);
        expect(fs.existsSync(generated)).toBe(false);
        expect(fs.readFileSync(ignore, 'utf8')).toBe('node_modules/\n');
        expect(gitIn(dir, ['status', '--porcelain'])).toBe('');
      } finally {
        snapshot.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses uncommitted nested ignore rules and exceptions from before the run', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-nested-ignore-'));
    try {
      gitIn(dir, ['init', '-q']);
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      const app = path.join(dir, 'app');
      fs.mkdirSync(app);
      fs.writeFileSync(path.join(dir, '.gitignore'), '/.gitignore\n*.txt\n');
      const ignore = path.join(app, '.gitignore');
      fs.writeFileSync(ignore, '!generated.txt\ncache/\n');
      const snapshot = await snapshotRun(dir);
      try {
        fs.writeFileSync(ignore, '*.txt\n');
        fs.writeFileSync(path.join(app, 'generated.txt'), 'generated\n');
        fs.writeFileSync(path.join(app, 'private.txt'), 'private\n');
        fs.mkdirSync(path.join(app, 'cache'));
        fs.writeFileSync(path.join(app, 'cache/data'), 'cached\n');
        const { changes } = await snapshot.compare();
        expect(changes).toEqual([
          { status: 'M', path: 'app/.gitignore' },
          { status: 'A', path: 'app/cache/data' },
          { status: 'A', path: 'app/generated.txt', newlyIgnored: true },
        ]);
        await restoreChanges(dir, snapshot.before, changes);
        expect(fs.existsSync(path.join(app, 'generated.txt'))).toBe(false);
        expect(fs.readFileSync(path.join(app, 'private.txt'), 'utf8')).toBe('private\n');
        expect(fs.existsSync(path.join(app, 'cache/data'))).toBe(false);
        expect(fs.readFileSync(ignore, 'utf8')).toBe('!generated.txt\ncache/\n');
      } finally {
        snapshot.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restores a new file the generator unignores but keeps an existing one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-unignored-'));
    try {
      gitIn(dir, ['init', '-q']);
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      const ignore = path.join(dir, '.gitignore');
      fs.writeFileSync(ignore, '.vscode/*\n');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-qm', 'init']);
      const settings = path.join(dir, '.vscode/settings.json');
      const launch = path.join(dir, '.vscode/launch.json');
      fs.mkdirSync(path.join(dir, '.vscode'));
      fs.writeFileSync(launch, '{ "user": true }\n');

      const snapshot = await snapshotRun(dir);
      try {
        fs.appendFileSync(ignore, '!.vscode/settings.json\n!.vscode/launch.json\n');
        fs.writeFileSync(settings, '{}\n');
        const { changes } = await snapshot.compare();
        expect(changes).toEqual([
          { status: 'M', path: '.gitignore' },
          { status: 'A', path: '.vscode/settings.json' },
        ]);
        await restoreChanges(dir, snapshot.before, changes);
        expect(fs.existsSync(settings)).toBe(false);
        expect(fs.readFileSync(launch, 'utf8')).toBe('{ "user": true }\n');
        expect(fs.readFileSync(ignore, 'utf8')).toBe('.vscode/*\n');
      } finally {
        snapshot.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses a relative core.excludesFile from before the run', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-excludes-file-'));
    try {
      gitIn(dir, ['init', '-q']);
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      gitIn(dir, ['config', 'core.excludesFile', '.localignore']);
      const ignore = path.join(dir, '.localignore');
      fs.writeFileSync(ignore, '*.secret\n');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-qm', 'init']);

      const snapshot = await snapshotRun(dir);
      try {
        fs.appendFileSync(ignore, 'generated.txt\n');
        fs.writeFileSync(path.join(dir, 'generated.txt'), 'generated\n');
        fs.writeFileSync(path.join(dir, 'new.secret'), 'secret\n');
        const { changes } = await snapshot.compare();
        expect(changes).toEqual([
          { status: 'M', path: '.localignore' },
          { status: 'A', path: 'generated.txt', newlyIgnored: true },
        ]);
        await restoreChanges(dir, snapshot.before, changes);
        expect(fs.existsSync(path.join(dir, 'generated.txt'))).toBe(false);
        expect(fs.readFileSync(path.join(dir, 'new.secret'), 'utf8')).toBe('secret\n');
        expect(fs.readFileSync(ignore, 'utf8')).toBe('*.secret\n');
      } finally {
        snapshot.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compare a new file in a directory that holds only ignored files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-ignored-dir-'));
    try {
      gitIn(dir, ['init', '-q']);
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      // The rules of the monorepo starter's .gitignore.
      fs.writeFileSync(
        path.join(dir, '.gitignore'),
        'node_modules\n.vscode/*\n!.vscode/extensions.json\n',
      );
      fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-qm', 'init']);
      fs.mkdirSync(path.join(dir, '.vscode'));
      fs.writeFileSync(path.join(dir, '.vscode/launch.json'), '{ "launch": true }\n');
      // An untracked package that holds only node_modules.
      fs.mkdirSync(path.join(dir, 'tools/new/node_modules'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'tools/new/node_modules/dep.js'), 'dep\n');

      const snapshot = await snapshotRun(dir);
      try {
        fs.writeFileSync(path.join(dir, '.vscode/extensions.json'), '{}\n');
        fs.writeFileSync(path.join(dir, '.vscode/launch.json'), '{ "generated": true }\n');
        fs.writeFileSync(path.join(dir, 'tools/new/package.json'), '{}\n');
        const { changes } = await snapshot.compare();
        expect(changes).toEqual([
          { status: 'A', path: '.vscode/extensions.json' },
          { status: 'A', path: 'tools/new/package.json' },
        ]);
        await restoreChanges(dir, snapshot.before, changes);
      } finally {
        snapshot.dispose();
      }
      expect(fs.existsSync(path.join(dir, '.vscode/extensions.json'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'tools/new/package.json'))).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'tools/new/node_modules/dep.js'), 'latin1')).toBe(
        'dep\n',
      );
      expect(gitIn(dir, ['status', '--porcelain'])).toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restore a file or directory that the generator replaced with the other type', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-replace-'));
    try {
      gitIn(dir, ['init', '-q']);
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      fs.writeFileSync(path.join(dir, 'config'), 'config\n');
      fs.mkdirSync(path.join(dir, 'lib'));
      fs.writeFileSync(path.join(dir, 'lib/util.ts'), 'export {};\n');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-qm', 'init']);

      const snapshot = await snapshotRun(dir);
      try {
        fs.rmSync(path.join(dir, 'config'));
        fs.mkdirSync(path.join(dir, 'config'));
        fs.writeFileSync(path.join(dir, 'config/a.json'), '{}\n');
        fs.rmSync(path.join(dir, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'lib'), 'lib\n');
        const { changes } = await snapshot.compare();
        await restoreChanges(dir, snapshot.before, changes);
      } finally {
        snapshot.dispose();
      }
      expect(fs.readFileSync(path.join(dir, 'config'), 'latin1')).toBe('config\n');
      expect(fs.readFileSync(path.join(dir, 'lib/util.ts'), 'latin1')).toBe('export {};\n');
      expect(gitIn(dir, ['status', '--porcelain'])).toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // git for Windows checks out symlinks as files unless core.symlinks is set.
  it.skipIf(process.platform === 'win32')(
    'restore a link that the generator replaced with a directory, and keep the file behind it',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-link-'));
      try {
        gitIn(dir, ['init', '-q']);
        gitIn(dir, ['config', 'core.autocrlf', 'false']);
        // The shared settings are ignored, so git has no copy of them.
        fs.writeFileSync(path.join(dir, '.gitignore'), '/shared/\n');
        fs.mkdirSync(path.join(dir, 'shared/vscode'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'shared/vscode/extensions.json'), '{ "shared": true }\n');
        fs.mkdirSync(path.join(dir, 'packages/app'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'packages/app/package.json'), '{}\n');
        fs.symlinkSync('../../shared/vscode', path.join(dir, 'packages/app/.vscode'));
        gitIn(dir, ['add', '-A']);
        gitIn(dir, ['commit', '-qm', 'init']);

        const snapshot = await snapshotRun(dir);
        try {
          // Bingo's `previously` removes the link, then the generator writes a
          // local directory.
          fs.unlinkSync(path.join(dir, 'packages/app/.vscode'));
          fs.mkdirSync(path.join(dir, 'packages/app/.vscode'));
          fs.writeFileSync(path.join(dir, 'packages/app/.vscode/extensions.json'), '{}\n');
          const { changes } = await snapshot.compare();
          expect(changes).toEqual([
            { status: 'D', path: 'packages/app/.vscode' },
            { status: 'A', path: 'packages/app/.vscode/extensions.json' },
          ]);
          await restoreChanges(dir, snapshot.before, changes);
        } finally {
          snapshot.dispose();
        }
        expect(fs.readlinkSync(path.join(dir, 'packages/app/.vscode'))).toBe('../../shared/vscode');
        expect(fs.readFileSync(path.join(dir, 'shared/vscode/extensions.json'), 'latin1')).toBe(
          '{ "shared": true }\n',
        );
        expect(gitIn(dir, ['status', '--porcelain'])).toBe('');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // git for Windows checks out symlinks as files unless core.symlinks is set.
  it.skipIf(process.platform === 'win32')(
    'remove a link to a directory that the generator added, and keep the directory',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-added-link-'));
      try {
        gitIn(dir, ['init', '-q']);
        fs.writeFileSync(path.join(dir, '.gitignore'), '/shared/\n');
        fs.mkdirSync(path.join(dir, 'shared'));
        fs.writeFileSync(path.join(dir, 'shared/settings.json'), '{}\n');
        gitIn(dir, ['add', '-A']);
        gitIn(dir, ['commit', '-qm', 'init']);

        const snapshot = await snapshotRun(dir);
        try {
          fs.symlinkSync('shared', path.join(dir, 'settings'));
          const { changes } = await snapshot.compare();
          expect(changes).toEqual([{ status: 'A', path: 'settings' }]);
          await restoreChanges(dir, snapshot.before, changes);
        } finally {
          snapshot.dispose();
        }
        expect(fs.existsSync(path.join(dir, 'settings'))).toBe(false);
        expect(fs.readFileSync(path.join(dir, 'shared/settings.json'), 'latin1')).toBe('{}\n');
        expect(gitIn(dir, ['status', '--porcelain'])).toBe('');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('restore the staged files that the generator changed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-transition-index-'));
    try {
      gitIn(dir, ['init', '-q']);
      gitIn(dir, ['config', 'core.autocrlf', 'false']);
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}\n');
      gitIn(dir, ['add', '-A']);
      gitIn(dir, ['commit', '-qm', 'init']);
      // Different staged and unstaged versions, as with --allow-dirty.
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "staged": true }\n');
      gitIn(dir, ['add', 'tsconfig.json']);
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "unstaged": true }\n');

      const snapshot = await snapshotRun(dir);
      try {
        // The generator rewrites and stages a file, and stages a new file.
        fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "generated": true }\n');
        fs.writeFileSync(path.join(dir, 'generated.txt'), 'generated\n');
        gitIn(dir, ['add', 'tsconfig.json', 'generated.txt']);
        const { changes } = await snapshot.compare();
        await restoreChanges(dir, snapshot.before, changes);
        snapshot.restoreIndex();
      } finally {
        snapshot.dispose();
      }
      expect(gitIn(dir, ['show', ':tsconfig.json'])).toBe('{ "staged": true }\n');
      expect(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'latin1')).toBe(
        '{ "unstaged": true }\n',
      );
      expect(fs.existsSync(path.join(dir, 'generated.txt'))).toBe(false);
      expect(gitIn(dir, ['diff', '--cached', '--name-only'])).toBe('tsconfig.json\n');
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
        const snapshot = await snapshotRun(dir);
        try {
          for (const name of Object.keys(files)) {
            fs.writeFileSync(path.join(dir, name), 'generated\n');
          }
          const { changes } = await snapshot.compare();
          await restoreChanges(dir, snapshot.before, changes, lineEndings);
        } finally {
          snapshot.dispose();
        }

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
