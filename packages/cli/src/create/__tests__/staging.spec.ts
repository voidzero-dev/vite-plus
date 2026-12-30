import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { loadConfigFromFile } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { VITE_CONFIG_FILES } from '../../utils/constants.ts';
import { readJsonFile } from '../../utils/json.ts';
import { findViteConfig } from '../../utils/vite-config-lookup.ts';
import {
  createStagingArea,
  findExistingProjectMarker,
  findKeptLintStagedConfig,
  findKeptViteConfig,
  hasOnlyIgnorableEntries,
  mergeIntoTarget,
  relativeStagingDir,
} from '../staging.ts';
import { ensureDefaultGitignoreEntries, ensureGitignoreVsCodeEditorConfigs } from '../utils.ts';

let rootDir: string;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-staging-test-'));
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function write(dir: string, name: string, content: string): void {
  const filePath = path.join(dir, name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function read(dir: string, name: string): string {
  return fs.readFileSync(path.join(dir, name), 'utf8');
}

describe('hasOnlyIgnorableEntries', () => {
  it('accepts .git and operating system metadata files', () => {
    expect(hasOnlyIgnorableEntries([])).toBe(true);
    expect(hasOnlyIgnorableEntries(['.git', '.DS_Store', 'Thumbs.db', 'desktop.ini'])).toBe(true);
  });

  it('rejects any other entry', () => {
    expect(hasOnlyIgnorableEntries(['.DS_Store', 'README.md'])).toBe(false);
    expect(hasOnlyIgnorableEntries(['.gitignore'])).toBe(false);
  });
});

describe('findExistingProjectMarker', () => {
  it('finds a package.json or a lockfile', () => {
    write(rootDir, 'README.md', 'mine');
    expect(findExistingProjectMarker(rootDir)).toBeUndefined();

    write(rootDir, 'pnpm-lock.yaml', '');
    expect(findExistingProjectMarker(rootDir)).toBe('pnpm-lock.yaml');

    write(rootDir, 'package.json', '{}');
    expect(findExistingProjectMarker(rootDir)).toBe('package.json');
  });

  it('finds a dangling package.json symlink', () => {
    fs.symlinkSync(path.join(rootDir, 'missing.json'), path.join(rootDir, 'package.json'));

    expect(findExistingProjectMarker(rootDir)).toBe('package.json');
  });
});

describe('createStagingArea', () => {
  it('keeps the target directory name and removes everything', () => {
    const staging = createStagingArea(path.join(rootDir, 'my-app'));

    expect(path.basename(staging.projectPath)).toBe('my-app');
    expect(fs.existsSync(path.dirname(staging.projectPath))).toBe(true);
    expect(staging.projectPath.startsWith(rootDir)).toBe(false);

    write(staging.projectPath, 'package.json', '{}');
    staging.remove();
    staging.remove();

    expect(fs.existsSync(path.dirname(staging.projectPath))).toBe(false);
  });
});

describe('relativeStagingDir', () => {
  it('returns a slash-separated relative path', () => {
    const projectPath = path.join(rootDir, 'staging', 'my-app');

    expect(relativeStagingDir(path.join(rootDir, 'project'), projectPath)).toBe(
      '../staging/my-app',
    );
  });

  it.skipIf(process.platform !== 'win32')('returns undefined for a path on another drive', () => {
    expect(
      relativeStagingDir(String.raw`D:\project`, String.raw`C:\Temp\vp-create-1\my-app`),
    ).toBeUndefined();
  });
});

function runTsc(cwd: string, args: Array<string>) {
  const typescript = createRequire(import.meta.url).resolve('typescript/package.json');
  const tsc = path.join(path.dirname(typescript), 'bin/tsc');
  return spawnSync(process.execPath, [tsc, ...args], { cwd, encoding: 'utf8' });
}

describe('mergeIntoTarget', () => {
  let sourceDir: string;
  let targetDir: string;

  beforeEach(() => {
    sourceDir = path.join(rootDir, 'source');
    targetDir = path.join(rootDir, 'target');
    fs.mkdirSync(sourceDir);
  });

  it('copies everything into a missing directory', () => {
    write(sourceDir, 'package.json', '{}');
    write(sourceDir, 'src/main.ts', 'main');

    expect(mergeIntoTarget(sourceDir, targetDir)).toEqual({
      written: ['package.json', 'src'],
      skipped: [],
      viteConfigs: [],
      gitignorePatterns: [],
    });
    expect(read(targetDir, 'package.json')).toBe('{}');
    expect(read(targetDir, 'src/main.ts')).toBe('main');
  });

  it('keeps existing files and reports them', () => {
    write(sourceDir, 'README.md', 'template');
    write(sourceDir, 'package.json', '{}');
    write(targetDir, 'README.md', 'mine');
    write(targetDir, 'LICENSE', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir)).toEqual({
      written: ['package.json'],
      skipped: ['README.md'],
      viteConfigs: [],
      gitignorePatterns: [],
    });
    expect(read(targetDir, 'README.md')).toBe('mine');
    expect(read(targetDir, 'LICENSE')).toBe('mine');
  });

  it('merges directories that exist on both sides', () => {
    write(sourceDir, 'src/main.ts', 'template');
    write(sourceDir, 'src/style.css', 'template');
    write(sourceDir, 'public/icon.svg', 'template');
    write(targetDir, 'src/main.ts', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir)).toEqual({
      written: ['public', 'src/style.css'],
      skipped: ['src/main.ts'],
      viteConfigs: [],
      gitignorePatterns: [],
    });
    expect(read(targetDir, 'src/main.ts')).toBe('mine');
    expect(read(targetDir, 'src/style.css')).toBe('template');
    expect(read(targetDir, 'public/icon.svg')).toBe('template');
  });

  it('keeps an entry whose type differs from the template entry', () => {
    write(sourceDir, 'docs/index.md', 'template');
    write(sourceDir, 'notes.md', 'template');
    write(targetDir, 'docs', 'mine');
    write(targetDir, 'notes.md/todo.md', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir).skipped).toEqual(['docs', 'notes.md']);
    expect(read(targetDir, 'docs')).toBe('mine');
    expect(read(targetDir, 'notes.md/todo.md')).toBe('mine');
  });

  it('appends missing template patterns to an existing .gitignore', () => {
    write(sourceDir, '.gitignore', 'node_modules\ndist\n*.log\n');
    write(targetDir, '.gitignore', '*.log\n');

    expect(mergeIntoTarget(sourceDir, targetDir).gitignorePatterns).toEqual([
      { path: '.gitignore', patterns: ['node_modules', 'dist'] },
    ]);
    expect(read(targetDir, '.gitignore')).toBe(
      '*.log\n\n# Added by vp create\nnode_modules\ndist\n',
    );
  });

  it.each([' node_modules', ' **/node_modules', '\t**/node_modules/', '**/node_modules\t'])(
    'adds a working node_modules rule after %j in an existing .gitignore',
    (rule) => {
      execFileSync('git', ['init', '-q'], { cwd: rootDir });
      write(sourceDir, '.gitignore', 'node_modules\n');
      write(targetDir, '.gitignore', `${rule}\n`);

      expect(mergeIntoTarget(sourceDir, targetDir).gitignorePatterns).toEqual([
        { path: '.gitignore', patterns: ['node_modules'] },
      ]);

      const files = ['node_modules/a/index.js', 'packages/b/node_modules/a/index.js'];
      expect(
        execFileSync('git', ['-c', 'core.excludesFile=', 'check-ignore', ...files], {
          cwd: targetDir,
          encoding: 'utf8',
        }),
      ).toBe(`${files.join('\n')}\n`);
    },
  );

  it('adds working dotenv rules after indented rules in an existing .gitignore', () => {
    write(sourceDir, '.gitignore', '.env\n.env.*\n');
    write(targetDir, '.gitignore', '  .env\n  .env.*\n');

    mergeIntoTarget(sourceDir, targetDir);
    expect(read(targetDir, '.gitignore')).toBe(
      '  .env\n  .env.*\n\n# Added by vp create\n.env\n.env.*\n',
    );
  });

  it('leaves out negations that would re-include an existing entry', () => {
    write(
      sourceDir,
      '.gitignore',
      '.vscode/*\n!.vscode/settings.json\n!.vscode/extensions.json\n!.idea/*.xml\n!.env.example\n',
    );
    write(sourceDir, '.vscode/extensions.json', 'template');
    write(sourceDir, '.vscode/settings.json', 'template');
    write(targetDir, '.gitignore', '.idea/\n');
    write(targetDir, '.vscode/settings.json', 'mine');
    write(targetDir, '.idea/workspace.xml', 'mine');

    const result = mergeIntoTarget(sourceDir, targetDir);

    expect(result.written).toEqual(['.vscode/extensions.json']);
    expect(result.skipped).toEqual(['.vscode/settings.json']);
    expect(result.gitignorePatterns).toEqual([
      { path: '.gitignore', patterns: ['.vscode/*', '!.vscode/extensions.json', '!/.env.example'] },
    ]);
  });

  it.each(['local', 'parent'])('preserves %s ignore rules for existing files', (scope) => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    write(scope === 'local' ? targetDir : rootDir, '.gitignore', '.env.*\n.vscode/\n');
    write(targetDir, 'api/.env.example', 'mine');
    write(targetDir, 'api/.vscode/settings.json', 'mine');
    write(targetDir, '.vscode/settings.json', 'mine');
    write(sourceDir, '.env.example', 'template');
    write(sourceDir, '.env.schema', 'template');
    write(sourceDir, 'web/.env.example', 'template');
    write(sourceDir, 'web/.env.schema', 'template');
    write(sourceDir, '.vscode/extensions.json', '{}');
    write(sourceDir, '.gitignore', '.vscode/*\n!.vscode/settings.json\n!.vscode/extensions.json\n');
    ensureDefaultGitignoreEntries(sourceDir);

    const visible = () =>
      execFileSync(
        'git',
        ['ls-files', '--others', '--exclude-standard', '--', '*.env.*', '*.json'],
        {
          cwd: targetDir,
          encoding: 'utf8',
        },
      );
    expect(visible()).toBe('');
    const { written } = mergeIntoTarget(sourceDir, targetDir);
    ensureGitignoreVsCodeEditorConfigs(targetDir, written);
    expect(visible()).toBe(
      '.env.example\n.env.schema\n.vscode/extensions.json\nweb/.env.example\nweb/.env.schema\n',
    );
  });

  it.each(['', '.env.local\n', '.env*\n', undefined])(
    'lets Git track each existing schema next to the rules %j',
    (rules) => {
      execFileSync('git', ['init', '-q'], { cwd: rootDir });
      if (rules !== undefined) {
        write(targetDir, '.gitignore', rules);
      }
      write(targetDir, '.env.local', 'mine');
      write(targetDir, '.env.schema', 'mine');
      write(targetDir, 'api/.env.schema', 'mine');
      write(sourceDir, 'package.json', '{}');
      ensureDefaultGitignoreEntries(sourceDir);

      mergeIntoTarget(sourceDir, targetDir);

      expect(
        execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', '*.env.*'], {
          cwd: targetDir,
          encoding: 'utf8',
        }),
      ).toBe('.env.schema\napi/.env.schema\n');
    },
  );

  it.each(['.env*\n!.env.production\n.env.local\n', '!.env.example\n.env*\n'])(
    'keeps an existing nested example ignored with the rules %j',
    (rules) => {
      execFileSync('git', ['init', '-q'], { cwd: rootDir });
      write(targetDir, '.gitignore', rules);
      write(targetDir, 'api/.env.example', 'mine');
      write(sourceDir, '.env.example', 'template');
      write(sourceDir, 'web/.env.example', 'template');
      ensureDefaultGitignoreEntries(sourceDir);

      mergeIntoTarget(sourceDir, targetDir);

      expect(
        execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', '*.env.*'], {
          cwd: targetDir,
          encoding: 'utf8',
        }),
      ).toBe('.env.example\nweb/.env.example\n');
    },
  );

  it.each([
    ['.env\n!.env.*\n*.local*\n', ['.env.production.local', 'api/.env.local']],
    ['!.env.example\napi/*\n', ['api/.env.example']],
    ['!.env.defaults\napi/.env*\n', ['api/.env.defaults']],
    ['.env*\n!.env.staging\n/web/**\n', ['web/.env.staging']],
  ])('keeps the files ignored that the rules %j ignore', (rules, names) => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    write(targetDir, '.gitignore', rules);
    names.forEach((name) => write(targetDir, name, 'mine'));
    write(sourceDir, '.env.example', 'template');
    ensureDefaultGitignoreEntries(sourceDir);
    const ignored = () =>
      execFileSync(
        'git',
        ['ls-files', '--others', '--ignored', '--exclude-standard', '--', ...names],
        { cwd: targetDir, encoding: 'utf8' },
      );
    const before = ignored();
    expect(before.trimEnd().split('\n')).toEqual(names);

    mergeIntoTarget(sourceDir, targetDir);

    expect(ignored()).toBe(before);
  });

  it.each([
    ['!.env.example\n.env*\n', '.env.*\n!.env.test\n'],
    ['.env.*\n!.env.example\n', '.env.*\n!.env.test\n'],
    ['.env*\n', '.env.*\n!.env.test\n*.local\n'],
    ['!/.env.test\n.env*\n', '.env.*\n!.env.test\n'],
  ])('shows only the `.env.test` files of the template with the rules %j and %j', (rules, own) => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    write(targetDir, '.gitignore', rules);
    write(targetDir, 'api/.env.test', 'mine');
    write(sourceDir, '.gitignore', own);
    write(sourceDir, '.env.test', 'template');
    write(sourceDir, 'web/.env.test', 'template');

    mergeIntoTarget(sourceDir, targetDir);

    expect(
      execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', '*.env.test'], {
        cwd: targetDir,
        encoding: 'utf8',
      }),
    ).toBe('.env.test\nweb/.env.test\n');
  });

  it.each(['.env\n', '.env*\n', 'node_modules\n.env\n.env.local\n'])(
    'shows only the `.env` files of the template with the rules %j',
    (rules) => {
      execFileSync('git', ['init', '-q'], { cwd: rootDir });
      write(targetDir, '.gitignore', rules);
      write(targetDir, 'api/.env', 'mine');
      write(sourceDir, '.gitignore', '.env.*\n!.env\n');
      write(sourceDir, '.env', 'template');
      write(sourceDir, 'web/.env', 'template');
      ensureDefaultGitignoreEntries(sourceDir);

      mergeIntoTarget(sourceDir, targetDir);

      expect(
        execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', '*.env'], {
          cwd: targetDir,
          encoding: 'utf8',
        }),
      ).toBe('.env\nweb/.env\n');
    },
  );

  it.each([
    ['.gitignore', '.env.*\n'],
    ['.gitignore', '*.env*\n'],
    ['.gitignore', '*.env\n*.env.*\n'],
    ['.gitignore', '.env.test\napi/*\n'],
    ['../.gitignore', '.env*\n'],
  ])('exposes no file for an exception without a file, with %s of %j', (file, rules) => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    write(targetDir, file, rules);
    write(targetDir, 'api/.env.test', 'mine');
    write(sourceDir, '.gitignore', '.env.*\n!.env.test\n');

    mergeIntoTarget(sourceDir, targetDir);
    // The user can add this file later, with local values.
    if (file === '.gitignore') {
      write(targetDir, '.env.test', 'mine');
    }

    expect(
      execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', '*.env.test'], {
        cwd: targetDir,
        encoding: 'utf8',
      }),
    ).toBe('');
  });

  it.each(['.env\n', '*.local\n', '.env.*\n!.env.example\n'])(
    'keeps an exception of the template for other files after its rule, with %j',
    (rules) => {
      execFileSync('git', ['init', '-q'], { cwd: rootDir });
      write(targetDir, '.gitignore', rules);
      write(
        sourceDir,
        '.gitignore',
        '.vscode/*\n!.vscode/*.code-snippets\n*.d.ts\n!src/**/*.d.ts\n',
      );
      write(sourceDir, '.vscode/app.code-snippets', '{}');
      write(sourceDir, 'src/types/app.d.ts', '');
      ensureDefaultGitignoreEntries(sourceDir);

      mergeIntoTarget(sourceDir, targetDir);

      expect(
        execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
          cwd: targetDir,
          encoding: 'utf8',
        }),
      ).toBe('.gitignore\n.vscode/app.code-snippets\nsrc/types/app.d.ts\n');
    },
  );

  it('keeps env files with an exception visible after adding the default exclusion', () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    write(targetDir, '.gitignore', '.env*\n!/.env.example\n!/\\[a]/.env.example\n!.env.defaults\n');
    write(targetDir, 'a/.env.example', 'mine');
    write(targetDir, 'a/.env.defaults', 'mine');
    write(sourceDir, '.env.example', 'template');
    write(sourceDir, '[a]/.env.example', 'template');
    ensureDefaultGitignoreEntries(sourceDir);

    expect(mergeIntoTarget(sourceDir, targetDir).gitignorePatterns).toEqual([
      {
        path: '.gitignore',
        patterns: ['node_modules', '.env', '.env.*', '!.env.schema'],
      },
    ]);

    expect(
      execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', '*.env.*'], {
        cwd: targetDir,
        encoding: 'utf8',
      }),
    ).toBe('.env.example\n[a]/.env.example\na/.env.defaults\n');
  });

  it('skips VS Code exceptions when .vscode is a file', () => {
    write(targetDir, '.vscode', 'mine');
    write(sourceDir, '.gitignore', 'dist\n!.vscode/settings.json\n');

    mergeIntoTarget(sourceDir, targetDir);

    expect(read(targetDir, '.gitignore')).toBe('dist\n');
    expect(read(targetDir, '.vscode')).toBe('mine');
  });

  it.skipIf(process.platform === 'win32')(
    'does not follow a linked .vscode directory for exceptions',
    () => {
      fs.mkdirSync(targetDir);
      fs.symlinkSync(rootDir, path.join(targetDir, '.vscode'));
      write(targetDir, '.gitignore', '.vscode/\n');
      write(sourceDir, '.gitignore', '!/.vscode/extensions.json\n');

      expect(mergeIntoTarget(sourceDir, targetDir).gitignorePatterns).toEqual([]);
    },
  );

  it('keeps an existing root example ignored when copying a new .gitignore', () => {
    write(targetDir, '.env.example', 'mine');
    write(
      sourceDir,
      '.gitignore',
      '# template\r\n.env.*\r\n!.env.example\r\n*.local\r\n!*.example.local\r\n',
    );

    mergeIntoTarget(sourceDir, targetDir);

    expect(read(targetDir, '.gitignore')).toBe(
      '# template\r\n.env.*\r\n*.local\r\n!*.example.local\r\n',
    );
  });

  it.each(['.env.test', '.env'])('exposes no existing %s with a new .gitignore', (name) => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    write(rootDir, '.gitignore', '.env*\n');
    write(targetDir, name, 'mine');
    write(targetDir, `api/${name}`, 'mine');
    write(sourceDir, '.gitignore', `node_modules\n.env*\n!${name}\n`);
    write(sourceDir, `web/${name}`, 'template');

    mergeIntoTarget(sourceDir, targetDir);

    expect(
      execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', '*.env*'], {
        cwd: targetDir,
        encoding: 'utf8',
      }),
    ).toBe(`web/${name}\n`);
  });

  it('checks negations against the directory of a nested .gitignore', () => {
    write(sourceDir, 'app/.gitignore', '*.local\n!keep.local\n!new.local\n');
    write(sourceDir, 'app/new.local', 'template');
    write(targetDir, 'app/.gitignore', '');
    write(targetDir, 'app/keep.local', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir).gitignorePatterns).toEqual([
      { path: 'app/.gitignore', patterns: ['*.local', '!new.local'] },
    ]);
  });

  it.skipIf(process.platform === 'win32')('does not follow a symlink in the target', () => {
    const outsideDir = path.join(rootDir, 'outside');
    fs.mkdirSync(outsideDir);
    fs.mkdirSync(targetDir);
    fs.symlinkSync(outsideDir, path.join(targetDir, 'src'));
    write(sourceDir, 'src/main.ts', 'template');

    expect(mergeIntoTarget(sourceDir, targetDir).skipped).toEqual(['src']);
    expect(fs.readdirSync(outsideDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('keeps the file mode of copied files', () => {
    write(sourceDir, 'bin/run.sh', '#!/bin/sh\n');
    fs.chmodSync(path.join(sourceDir, 'bin/run.sh'), 0o755);

    mergeIntoTarget(sourceDir, targetDir);

    expect(fs.statSync(path.join(targetDir, 'bin/run.sh')).mode & 0o777).toBe(0o755);
  });

  it.each(VITE_CONFIG_FILES)('keeps an existing %s as the config that Vite loads', (name) => {
    write(sourceDir, 'package.json', '{}');
    write(sourceDir, 'vite.config.ts', 'template');
    write(targetDir, name, 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir)).toEqual({
      written: ['package.json', 'vite.config.template.ts'],
      skipped: [],
      viteConfigs: [{ kept: name, template: 'vite.config.template.ts' }],
      gitignorePatterns: [],
    });
    expect(findViteConfig(targetDir)).toBe(path.join(targetDir, name));
    expect(read(targetDir, name)).toBe('mine');
    expect(read(targetDir, 'vite.config.template.ts')).toBe('template');
  });

  it('keeps the extension of the template config', () => {
    write(sourceDir, 'vite.config.mts', 'template');
    write(targetDir, 'vite.config.ts', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir).viteConfigs).toEqual([
      { kept: 'vite.config.ts', template: 'vite.config.template.mts' },
    ]);
  });

  it('checks the Vite config of each directory on its own', () => {
    write(sourceDir, 'vite.config.ts', 'root');
    write(sourceDir, 'apps/admin/vite.config.ts', 'admin');
    write(sourceDir, 'apps/website/vite.config.ts', 'website');
    write(targetDir, 'apps/website/vite.config.mts', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir)).toEqual({
      written: ['apps/admin', 'apps/website/vite.config.template.ts', 'vite.config.ts'],
      skipped: [],
      viteConfigs: [
        {
          kept: 'apps/website/vite.config.mts',
          template: 'apps/website/vite.config.template.ts',
        },
      ],
      gitignorePatterns: [],
    });
    expect(read(targetDir, 'vite.config.ts')).toBe('root');
    expect(read(targetDir, 'apps/admin/vite.config.ts')).toBe('admin');
    expect(read(targetDir, 'apps/website/vite.config.mts')).toBe('mine');
  });

  it('reports the first of several existing Vite configs', () => {
    write(sourceDir, 'vite.config.ts', 'template');
    write(targetDir, 'vite.config.mts', 'mine');
    write(targetDir, 'vite.config.js', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir).viteConfigs).toEqual([
      { kept: 'vite.config.js', template: 'vite.config.template.ts' },
    ]);
  });

  it('does not replace an existing vite.config.template.ts', () => {
    write(sourceDir, 'vite.config.ts', 'template');
    write(targetDir, 'vite.config.js', 'mine');
    write(targetDir, 'vite.config.template.ts', 'mine');

    expect(mergeIntoTarget(sourceDir, targetDir)).toEqual({
      written: [],
      skipped: ['vite.config.template.ts'],
      viteConfigs: [],
      gitignorePatterns: [],
    });
    expect(read(targetDir, 'vite.config.template.ts')).toBe('mine');
  });

  // The lists and options of `tsconfig.node.json` in the React, Vue, Svelte, Solid, Preact, and
  // Qwik templates of create-vite. `types` is empty because the test installs no packages.
  const NODE_TSCONFIG = `{
  "compilerOptions": {
    "tsBuildInfoFile": "./node_modules/.tmp/tsconfig.node.tsbuildinfo",
    "target": "es2023",
    "types": [],
    /* Bundler mode */
    "module": "nodenext",
    "verbatimModuleSyntax": true,
    "noEmit": true
  },
  "include": ["vite.config.ts"]
}
`;

  it.each([
    ['js', 'export default {};\n'],
    ['mjs', 'export default {};\n'],
    ['cjs', 'module.exports = {};\n'],
    ['mts', 'export default {};\n'],
    ['cts', 'declare const module: { exports: object };\nmodule.exports = {};\n'],
    ['ts', 'export default {};\n'],
  ])('keeps `tsc -b` working next to an existing vite.config.%s', (extension, content) => {
    write(sourceDir, 'package.json', '{ "type": "module" }');
    write(
      sourceDir,
      'tsconfig.json',
      '{ "files": [], "references": [{ "path": "./tsconfig.node.json" }] }',
    );
    write(sourceDir, 'tsconfig.node.json', NODE_TSCONFIG);
    write(sourceDir, 'vite.config.ts', 'export default {};\n');
    write(targetDir, `vite.config.${extension}`, content);

    mergeIntoTarget(sourceDir, targetDir);
    // `vp create` tells the user to delete this file.
    fs.rmSync(path.join(targetDir, 'vite.config.template.ts'));

    const build = runTsc(targetDir, ['-b', '--listFiles']);
    expect(build.stdout).toContain(`/vite.config.${extension}`);
    expect(build.status).toBe(0);
    expect(read(targetDir, 'tsconfig.node.json')).toContain('/* Bundler mode */');
  });

  // create-vite 5.2 and create-electron-vite have a `tsconfig.node.json` without `noEmit`.
  it('does not let `tsc -b` write over an existing vite.config.js', () => {
    write(sourceDir, 'package.json', '{ "type": "module" }');
    write(
      sourceDir,
      'tsconfig.node.json',
      '{ "compilerOptions": { "composite": true, "module": "esnext", "moduleResolution": "bundler", "types": [] }, "include": ["vite.config.ts"] }',
    );
    write(sourceDir, 'vite.config.ts', 'export default {};\n');
    write(targetDir, 'vite.config.js', '// mine\nexport default {};\n');

    mergeIntoTarget(sourceDir, targetDir);

    expect(runTsc(targetDir, ['-b', 'tsconfig.node.json'])).toMatchObject({ status: 0 });
    expect(read(targetDir, 'vite.config.js')).toBe('// mine\nexport default {};\n');
  });

  it('keeps a tsconfig that already names the existing Vite config', () => {
    write(sourceDir, 'tsconfig.json', '{ "include": ["vite.config.js"] }');
    write(sourceDir, 'vite.config.js', 'template');
    write(targetDir, 'vite.config.js', 'mine');

    mergeIntoTarget(sourceDir, targetDir);

    expect(read(targetDir, 'tsconfig.json')).toBe('{ "include": ["vite.config.js"] }');
  });

  it('points every new tsconfig at the existing Vite config of its directory', () => {
    write(
      sourceDir,
      'tsconfig.json',
      '{ "include": ["*.ts", "apps/admin/vite.config.ts", "apps/website/vite.config.ts"] }',
    );
    write(sourceDir, 'apps/admin/tsconfig.json', '{ "include": ["vite.config.ts"] }');
    write(sourceDir, 'apps/admin/vite.config.ts', 'template');
    write(sourceDir, 'apps/website/tsconfig.json', '{ "include": ["vite.config.ts"] }');
    write(sourceDir, 'apps/website/vite.config.ts', 'template');
    write(targetDir, 'apps/website/vite.config.mts', 'mine');

    mergeIntoTarget(sourceDir, targetDir);

    expect(read(targetDir, 'tsconfig.json')).toBe(
      '{ "include": ["*.ts", "apps/admin/vite.config.ts", "apps/website/vite.config.mts"] }',
    );
    expect(read(targetDir, 'apps/admin/tsconfig.json')).toBe('{ "include": ["vite.config.ts"] }');
    expect(read(targetDir, 'apps/website/tsconfig.json')).toBe(
      '{ "include": ["vite.config.mts"] }',
    );
  });

  it.each([
    ['vp lint -c vite.config.ts src', 'vp lint -c vite.config.mts src'],
    ['vp fmt --config=./vite.config.ts src', 'vp fmt --config=./vite.config.mts src'],
    ['vp fmt -c "vite.config.ts" && vp build', 'vp fmt -c "vite.config.mts" && vp build'],
    ['vp exec vite build -c=vite.config.ts', 'vp exec vite build -c=vite.config.mts'],
    ['CI=1 vp dev -c vite.config.ts --port $PORT', 'CI=1 vp dev -c vite.config.mts --port $PORT'],
    ['vp lint -c vite.config.ts | tee log', 'vp lint -c vite.config.mts | tee log'],
    [
      'vp test --root src -c vite.config.ts | vp lint -c vite.config.ts',
      'vp test --root src -c vite.config.ts | vp lint -c vite.config.mts',
    ],
    [
      'concurrently "vp dev -c vite.config.ts" "vp test -c \'vite.config.ts\'"',
      'concurrently "vp dev -c vite.config.mts" "vp test -c \'vite.config.mts\'"',
    ],
    [
      'cd packages/ui && vp lint -c ../../vite.config.ts',
      'cd packages/ui && vp lint -c ../../vite.config.mts',
    ],
  ])('points the script `%s` at the existing Vite config', (script, expected) => {
    write(sourceDir, 'package.json', JSON.stringify({ scripts: { script } }));
    write(sourceDir, 'vite.config.ts', 'template');
    write(targetDir, 'vite.config.mts', 'mine');

    mergeIntoTarget(sourceDir, targetDir);

    expect(readJsonFile(path.join(targetDir, 'package.json'))).toEqual({
      scripts: { script: expected },
    });
  });

  it.each([
    'cd packages/ui && vp lint -c vite.config.ts',
    'vp -C packages/ui lint -c vite.config.ts',
    'vp test --root packages/ui -c vite.config.ts',
    'vp lint -c packages/ui/vite.config.ts',
    'vp lint -c vite.config.tsx',
    'cd "$DIR"; vp lint -c vite.config.ts',
    'sh -c "cd packages/ui && vp lint -c vite.config.ts"',
    '$(cat vite.config.ts)',
    'npm run lint -w ui -- -c vite.config.ts',
    'pnpm --filter ui exec vp lint -c vite.config.ts',
    'vp run ui#lint -c vite.config.ts',
    'find packages -name vite.config.ts',
    `sh -c "cd packages/ui && concurrently \\"vp dev -c vite.config.ts --port $PORT\\""`,
  ])('keeps the script `%s`, which reads another Vite config', (script) => {
    const manifest = JSON.stringify({ scripts: { script } });
    write(sourceDir, 'package.json', manifest);
    write(sourceDir, 'vite.config.ts', 'template');
    write(sourceDir, 'packages/ui/vite.config.ts', 'template');
    write(targetDir, 'vite.config.mts', 'mine');

    mergeIntoTarget(sourceDir, targetDir);

    expect(read(targetDir, 'package.json')).toBe(manifest);
  });

  it('points the scripts of each new package at the existing Vite config', () => {
    const commands = {
      scripts: { lint: 'vp lint -c vite.config.ts' },
      'lint-staged': { '*.ts': ['vp lint -c vite.config.ts'] },
    };
    const ownConfig = JSON.stringify(commands);
    const rootConfig = ownConfig.replaceAll('vite.config.ts', '../../vite.config.ts');
    write(sourceDir, 'vite.config.ts', 'template');
    write(sourceDir, 'packages/a/package.json', rootConfig);
    write(sourceDir, 'packages/b/package.json', ownConfig);
    write(sourceDir, 'packages/b/vite.config.ts', 'template');
    write(sourceDir, 'packages/c/package.json', '{ {{ name }}: "vite.config.ts" }');
    write(sourceDir, 'packages/d/package.json', rootConfig);
    write(sourceDir, 'packages/e/package.json', '["vite.config.ts"]');
    write(targetDir, 'vite.config.mts', 'mine');
    write(
      targetDir,
      'packages/d/package.json',
      '{ "scripts": { "lint": "vp lint -c ../../vite.config.ts" } }',
    );

    mergeIntoTarget(sourceDir, targetDir);

    const readPackage = (name: string) =>
      readJsonFile(path.join(targetDir, 'packages', name, 'package.json'));
    expect(readPackage('a')).toEqual(JSON.parse(rootConfig.replaceAll('config.ts', 'config.mts')));
    expect(readPackage('b')).toEqual(commands);
    expect(read(targetDir, 'packages/c/package.json')).toBe('{ {{ name }}: "vite.config.ts" }');
    expect(readPackage('d')).toEqual({ scripts: { lint: 'vp lint -c ../../vite.config.ts' } });
  });

  it.each([
    ['ts', './vite.config.ts', 'mts', './vite.config.mts'],
    ['ts', './vite.config.ts', 'js', './vite.config.js'],
    // TypeScript rejects a `.mts` extension by default.
    ['ts', './vite.config', 'mts', './vite.config.mjs'],
    ['ts', './vite.config.js', 'mts', './vite.config.mjs'],
    ['ts', './vite.config.js', 'js', './vite.config.js'],
    ['js', './vite.config.ts', 'cts', './vite.config.cts'],
  ])(
    'points an import in a new .%s file from %s at vite.config.%s',
    async (extension, specifier, kept, expected) => {
      const importer = `vitest.config.${extension}`;
      const source = `import viteConfig from '${specifier}';

// Uses vite.config.ts.
export default { ...viteConfig, test: { globals: true } };
`;
      write(sourceDir, 'package.json', '{ "type": "module" }');
      write(sourceDir, importer, source);
      write(sourceDir, 'vite.config.ts', 'export default { base: "/template/" };');
      write(
        targetDir,
        `vite.config.${kept}`,
        `${kept === 'cts' ? 'module.exports =' : 'export default'} { base: "/mine/" };`,
      );

      mergeIntoTarget(sourceDir, targetDir);
      fs.rmSync(path.join(targetDir, 'vite.config.template.ts'));

      expect(read(targetDir, importer)).toBe(source.replace(specifier, expected));
      const loaded = await loadConfigFromFile(
        { command: 'serve', mode: 'test' },
        path.join(targetDir, importer),
        targetDir,
      );
      expect(loaded?.config.base).toBe('/mine/');
    },
  );

  it('points the other references in new modules at the existing Vite config', () => {
    write(sourceDir, 'vite.config.ts', 'template');
    write(
      sourceDir,
      'vitest.config.ts',
      `import type { UserConfig } from 'vite';
export { default as base } from "./vite.config.ts";
const load = () => import('./vite.config.ts');
const configs = ['ui'].map((name) => path.join('packages', name, 'vite.config.ts'));
const lint = { command: 'vp lint -c vite.config.ts', cwd: 'packages/ui' };
export default { test: { projects: ['./vite.config.ts', { extends: './vite.config.ts' }] } };
`,
    );
    write(
      sourceDir,
      'packages/ui/vite.config.ts',
      `import root from '../../vite.config.ts';
export default { ...root };
`,
    );
    write(
      sourceDir,
      'packages/ui/vitest.config.ts',
      `export { default } from './vite.config.ts';\n`,
    );
    write(sourceDir, 'packages/ui/broken.ts', `import './vite.config.ts`);
    write(targetDir, 'vite.config.mts', 'mine');
    write(targetDir, 'mine.config.ts', `import './vite.config.ts';\n`);

    mergeIntoTarget(sourceDir, targetDir);

    expect(read(targetDir, 'vitest.config.ts')).toBe(`import type { UserConfig } from 'vite';
export { default as base } from "./vite.config.mts";
const load = () => import('./vite.config.mts');
const configs = ['ui'].map((name) => path.join('packages', name, 'vite.config.ts'));
const lint = { command: 'vp lint -c vite.config.ts', cwd: 'packages/ui' };
export default { test: { projects: ['./vite.config.mts', { extends: './vite.config.mts' }] } };
`);
    expect(read(targetDir, 'packages/ui/vite.config.ts')).toBe(
      `import root from '../../vite.config.mts';
export default { ...root };
`,
    );
    expect(read(targetDir, 'packages/ui/vitest.config.ts')).toBe(
      `export { default } from './vite.config.ts';\n`,
    );
    expect(read(targetDir, 'packages/ui/broken.ts')).toBe(`import './vite.config.ts`);
    expect(read(targetDir, 'mine.config.ts')).toBe(`import './vite.config.ts';\n`);
  });

  it('does not change an existing tsconfig', () => {
    write(sourceDir, 'tsconfig.node.json', NODE_TSCONFIG);
    write(sourceDir, 'vite.config.ts', 'template');
    write(targetDir, 'vite.config.mts', 'mine');
    write(targetDir, 'tsconfig.node.json', '{ "include": ["vite.config.ts"] }');
    write(targetDir, 'tsconfig.json', '{ "include": ["vite.config.ts"] }');

    mergeIntoTarget(sourceDir, targetDir);

    expect(read(targetDir, 'tsconfig.node.json')).toBe('{ "include": ["vite.config.ts"] }');
    expect(read(targetDir, 'tsconfig.json')).toBe('{ "include": ["vite.config.ts"] }');
  });

  it('keeps a dangling vite.config.ts symlink', () => {
    write(sourceDir, 'vite.config.ts', 'template');
    fs.mkdirSync(targetDir);
    fs.symlinkSync(path.join(rootDir, 'missing.ts'), path.join(targetDir, 'vite.config.ts'));

    expect(mergeIntoTarget(sourceDir, targetDir).viteConfigs).toEqual([
      { kept: 'vite.config.ts', template: 'vite.config.template.ts' },
    ]);
    expect(fs.existsSync(path.join(rootDir, 'missing.ts'))).toBe(false);
  });
});

describe('findKeptViteConfig', () => {
  let sourceDir: string;
  let targetDir: string;

  beforeEach(() => {
    sourceDir = path.join(rootDir, 'source');
    targetDir = path.join(rootDir, 'target');
    write(sourceDir, 'vite.config.ts', 'template');
  });

  it.each(VITE_CONFIG_FILES)('finds an existing %s', (name) => {
    write(targetDir, name, 'mine');

    expect(findKeptViteConfig(targetDir, mergeIntoTarget(sourceDir, targetDir))).toBe(name);
  });

  it('finds an existing config when the template has none', () => {
    fs.rmSync(path.join(sourceDir, 'vite.config.ts'));
    write(targetDir, 'vite.config.mts', 'mine');

    expect(findKeptViteConfig(targetDir, mergeIntoTarget(sourceDir, targetDir))).toBe(
      'vite.config.mts',
    );
  });

  it('finds a dangling symlink, which a write would follow', () => {
    fs.mkdirSync(targetDir);
    fs.symlinkSync(path.join(rootDir, 'missing.ts'), path.join(targetDir, 'vite.config.ts'));

    expect(findKeptViteConfig(targetDir, mergeIntoTarget(sourceDir, targetDir))).toBe(
      'vite.config.ts',
    );
  });

  it('returns undefined when only the template has a config', () => {
    expect(findKeptViteConfig(targetDir, mergeIntoTarget(sourceDir, targetDir))).toBeUndefined();
  });
});

describe('findKeptLintStagedConfig', () => {
  let sourceDir: string;
  let targetDir: string;

  beforeEach(() => {
    sourceDir = path.join(rootDir, 'source');
    targetDir = path.join(rootDir, 'target');
    write(sourceDir, 'vite.config.ts', 'export default {};\n');
  });

  it.each(['.lintstagedrc.json', '.lintstagedrc'])('finds an existing %s', (name) => {
    write(targetDir, name, '{ "*.py": "ruff check" }\n');

    expect(findKeptLintStagedConfig(targetDir, mergeIntoTarget(sourceDir, targetDir))).toBe(name);
  });

  it('finds an existing config at the path of the one from the template', () => {
    write(sourceDir, '.lintstagedrc.json', '{ "*.ts": "vp lint" }\n');
    write(targetDir, '.lintstagedrc.json', '{ "*.py": "ruff check" }\n');

    expect(findKeptLintStagedConfig(targetDir, mergeIntoTarget(sourceDir, targetDir))).toBe(
      '.lintstagedrc.json',
    );
  });

  it('ignores the config of the template', () => {
    write(sourceDir, '.lintstagedrc.json', '{ "*.ts": "vp lint" }\n');

    expect(
      findKeptLintStagedConfig(targetDir, mergeIntoTarget(sourceDir, targetDir)),
    ).toBeUndefined();
  });

  it.each([
    ['staged rules', 'vite.config.ts', 'export default { staged: { "*.ts": "vp lint" } };\n'],
    ['hooks', '.vite-hooks/pre-commit', 'vp check\n'],
  ])('ignores an existing config when the template has %s', (_, name, content) => {
    write(sourceDir, name, content);
    write(targetDir, '.lintstagedrc.json', '{ "*.py": "ruff check" }\n');

    expect(
      findKeptLintStagedConfig(targetDir, mergeIntoTarget(sourceDir, targetDir)),
    ).toBeUndefined();
  });
});
