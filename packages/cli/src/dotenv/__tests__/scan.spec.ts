import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import type { LoadedEnvGraph } from '../integration.ts';
import type { ScanOptions } from '../scan.ts';
import { reportScan, scanProject } from '../scan.ts';

const SECRET = 'sk_live_1234567890';

describe('vp dotenv scan', () => {
  let dir: string;
  let graph: LoadedEnvGraph;

  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-scan-')));
    // A Git hook that runs these tests sets variables for its own repository.
    for (const name of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_PREFIX']) {
      vi.stubEnv(name, undefined);
    }
    graph = {
      basePath: dir,
      config: { API_KEY: { value: SECRET, isSensitive: true }, PORT: { value: 3000 } },
      sources: [{ path: '.env.local' }, { path: '.env.schema' }],
    };
    write('.env.schema', 'API_KEY=\n');
    write('.env.local', `API_KEY=${SECRET}\n`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(file: string, content: string | Buffer): void {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }

  function git(...args: Array<string>): void {
    const config = ['user.name=Test', 'user.email=test@example.invalid', 'commit.gpgsign=false'];
    const configArgs = config.flatMap((entry) => ['-c', entry]);
    const { status, stderr } = spawnSync('git', [...configArgs, ...args], { cwd: dir });
    if (status !== 0) {
      throw new Error(stderr.toString());
    }
  }

  function options(overrides: Partial<ScanOptions> = {}): ScanOptions {
    return { cwd: dir, targets: [], staged: false, includeIgnored: false, ...overrides };
  }

  function scan(overrides?: Partial<ScanOptions>) {
    return scanProject(options(overrides), graph);
  }

  /** The files with a copy of the secret, from the root of the project. */
  function leaks(overrides?: Partial<ScanOptions>): Array<string> {
    return scan(overrides)
      .leaks.map(({ file }) => path.relative(dir, path.resolve(dir, file)).replaceAll('\\', '/'))
      .toSorted();
  }

  describe('in a Git repository', () => {
    beforeEach(() => {
      git('init', '-q');
      write('.gitignore', '*.local\ndist\nnode_modules\n');
      write('src/a.ts', `const key = '${SECRET}';\n`);
      write('src/clean.ts', 'const key = process.env.API_KEY;\n');
      write('dist/app.js', `const key = '${SECRET}';\n`);
      write('node_modules/pkg/index.js', `const key = '${SECRET}';\n`);
    });

    it('scans the files that Git tracks or would add', () => {
      write('src/deleted.ts', SECRET);
      git('add', 'src/deleted.ts', 'src/clean.ts');
      fs.rmSync(path.join(dir, 'src/deleted.ts'));
      const { leaks: found, scanned } = scan();
      expect(found).toEqual([
        { key: 'API_KEY', file: path.join(dir, 'src/a.ts'), line: 1, column: 14 },
      ]);
      // .env.schema, .gitignore, src/a.ts, and src/clean.ts
      expect(scanned).toBe(4);
      expect(leaks({ cwd: path.join(dir, 'src') })).toEqual(['src/a.ts']);
    });

    it('reports an env file that Git does not ignore', () => {
      write('.env', `API_KEY=${SECRET}\n`);
      expect(leaks()).toEqual(['.env', 'src/a.ts']);
    });

    it('adds the files that Git ignores, without the env files that hold the values', () => {
      write('.env.production.local', `API_KEY=${SECRET}\n`);
      expect(leaks({ includeIgnored: true })).toEqual(['dist/app.js', 'src/a.ts']);
      expect(leaks({ targets: ['.'] })).toEqual(['dist/app.js', 'src/a.ts']);
      expect(leaks({ targets: ['.env.local'] })).toEqual(['.env.local']);
    });

    it('looks for the values in the env files of each environment that Git ignores', () => {
      write('.gitignore', '*.local\n.env.staging\ndist\nnode_modules\n');
      write('.env.production.local', 'API_KEY=sk_live_of_production\nPORT=43210\n');
      write('.env.staging', "API_KEY='sk_of_staging'\n");
      // Git has this file, so its value is no secret.
      write('.env.test', 'API_KEY=sk_test_dummy\n');
      write('dist/production.js', 'sk_live_of_production');
      write('dist/staging.js', 'sk_of_staging');
      write('dist/test.js', 'sk_test_dummy, 43210');
      const files = ['dist/app.js', 'dist/production.js', 'dist/staging.js'];
      expect(leaks({ targets: ['dist'] })).toEqual(files);
      expect(leaks({ includeIgnored: true })).toEqual([...files, 'src/a.ts']);
      // A hook of a linked worktree has a `GIT_DIR`, and the rules are above the package.
      write('packages/app/.env.staging', 'API_KEY=sk_of_the_package\n');
      write('packages/app/a.ts', 'sk_of_the_package');
      graph.sources = [{ path: 'packages/app/.env.schema' }];
      vi.stubEnv('GIT_DIR', path.join(dir, '.git'));
      expect(leaks({ cwd: path.join(dir, 'packages/app') })).toEqual(['packages/app/a.ts']);
    });

    it('does not look for a text in an env file that varlock has to resolve', () => {
      const texts = ['exec("read-secret api-key")', '$OTHER_KEY-suffix'];
      write('.env.production.local', `API_KEY=${texts[0]}\n`);
      write('.env.staging.local', `API_KEY=${texts[1]}\n`);
      write('src/a.ts', texts.join('\n'));
      expect(leaks()).toEqual([]);
      write('.env.staging.local', `API_KEY='${texts[1]}'\n`);
      expect(leaks()).toEqual(['src/a.ts']);
    });

    it('takes a variable that only an env file of another environment has for a secret', () => {
      // The graph has no `@internal` item. Whether it is a secret is not known.
      write('.env.schema', 'API_KEY=\n# @internal @public\nVAULT_ACCOUNT=\n');
      write(
        '.env.production.local',
        'STRIPE_KEY=sk_of_production\nPORT=43210\nVAULT_ACCOUNT=acme-production\n',
      );
      write('src/a.ts', 'sk_of_production, 43210, acme-production');
      expect(scan().leaks.map(({ key }) => key)).toEqual(['STRIPE_KEY']);
    });

    it('reports an env file of another environment that Git does not ignore', () => {
      write('.gitignore', '.env.local\ndist\nnode_modules\n');
      write('.env.production.local', 'API_KEY=sk_live_of_production\n');
      write('src/a.ts', '');
      expect(leaks()).toEqual(['.env.production.local']);
    });

    it('asks Git about each directory that the user names', () => {
      for (const name of ['.env', '.env.example', 'config.ts']) {
        write(`packages/other/${name}`, `API_KEY=${SECRET}\n`);
      }
      write('packages/other/.env.local', `API_KEY=${SECRET}\n`);
      const cwd = path.join(dir, 'src');
      expect(leaks({ cwd, targets: ['../packages/other'] })).toEqual([
        'packages/other/.env',
        'packages/other/.env.example',
        'packages/other/config.ts',
      ]);
    });

    it('finds an env file in a directory that Git ignores: it is a copy', () => {
      write('dist/.env', `API_KEY=${SECRET}\n`);
      write('dist/server/.env.production', `API_KEY=${SECRET}\n`);
      const files = ['dist/.env', 'dist/app.js', 'dist/server/.env.production'];
      expect(leaks({ targets: ['dist'] })).toEqual(files);
      expect(leaks({ targets: ['.'] })).toEqual([...files, 'src/a.ts']);
    });

    it('scans the paths and globs that the user names', () => {
      write('src/[slug].ts', SECRET);
      expect(leaks({ targets: ['dist'] })).toEqual(['dist/app.js']);
      expect(leaks({ targets: ['src/[slug].ts', 'src'] })).toEqual(['src/[slug].ts', 'src/a.ts']);
      expect(leaks({ targets: ['src/*.ts'] })).toEqual(['src/[slug].ts', 'src/a.ts']);
      expect(() => scan({ targets: ['src', 'dits'] })).toThrow('No file or directory matches dits');
      expect(() => scan({ targets: ['dits/*.js'] })).toThrow(
        'No file or directory matches dits/*.js',
      );
    });

    it('lists the files of a package in a hook of a linked worktree', () => {
      write('packages/app/a.ts', SECRET);
      write('packages/app/.env.local', `API_KEY=${SECRET}\n`);
      write('packages/app/dist/app.js', SECRET);
      vi.stubEnv('GIT_DIR', path.join(dir, '.git'));
      expect(leaks({ cwd: path.join(dir, 'packages/app') })).toEqual(['packages/app/a.ts']);
    });

    it('finds a value that only the index has', () => {
      git('add', 'src');
      write('src/a.ts', 'const key = process.env.API_KEY;\n');
      write('src/later.ts', SECRET);
      expect(leaks({ staged: true })).toEqual(['src/a.ts']);
      expect(leaks()).toEqual(['src/later.ts']);
    });

    it('scans the whole index from every directory, also in a hook of a linked worktree', () => {
      // Windows has no line breaks in file names.
      const name = `packages/app/a b${process.platform === 'win32' ? '' : '\n'}.ts`;
      write(name, SECRET);
      git('add', 'src', 'packages');
      const files = [name, 'src/a.ts'];
      const cwd = path.join(dir, 'packages/app');
      const staged = () => scan({ cwd, staged: true }).leaks.map(({ file }) => file);
      expect(staged()).toEqual(files);
      git('config', 'diff.relative', 'true');
      expect(staged()).toEqual(files);
      // Git then takes the working directory as the root of the working tree.
      vi.stubEnv('GIT_DIR', path.join(dir, '.git'));
      expect(staged()).toEqual(files);
    });

    it('scans only what changes, in as many batches as it needs', () => {
      git('add', '.');
      git('commit', '-q', '-m', 'first');
      const names = Array.from({ length: 120 }, (_, index) => `many/${index}.txt`);
      for (const name of names) {
        write(name, `${name}\n`);
      }
      write('many/119.txt', SECRET);
      write('many/image.png', Buffer.from([0x89, 0x00, 0x01]));
      git('add', 'many');
      git('rm', '-q', '--cached', 'src/clean.ts');
      const { leaks: found, scanned } = scan({ staged: true });
      expect(found.map(({ file }) => file)).toEqual(['many/119.txt']);
      expect(scanned).toBe(120);
    });

    it('goes on after a staged submodule', () => {
      write('sub/file.txt', 'text\n');
      const sub = ['-C', path.join(dir, 'sub')];
      git(...sub, 'init', '-q');
      git(...sub, 'add', '.');
      git(...sub, 'commit', '-q', '-m', 'first');
      write('z.ts', SECRET);
      git('add', 'src/clean.ts', 'sub', 'z.ts');
      expect(leaks({ staged: true })).toEqual(['z.ts']);
      expect(leaks()).toEqual(['src/a.ts', 'z.ts']);
    });

    // Windows asks for a permission to create the link.
    it.skipIf(process.platform === 'win32')('follows a link out of the repository', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-outside-'));
      onTestFinished(() => fs.rmSync(outside, { recursive: true, force: true }));
      fs.writeFileSync(path.join(outside, 'main.js'), SECRET);
      fs.symlinkSync(outside, path.join(dir, 'result'));
      expect(leaks({ targets: ['result'] })).toEqual(['result/main.js']);
    });

    it('prints the places and never a value', () => {
      const error = vi.spyOn(console, 'error').mockReturnValue(undefined);
      expect(reportScan(options(), graph)).toBe(1);
      const output = error.mock.calls.flat().join('\n');
      expect(output).toContain('  API_KEY: src/a.ts:1:14\n');
      expect(output).not.toContain(SECRET);
    });

    it('says which sensitive items it does not look for', () => {
      const error = vi.spyOn(console, 'error').mockReturnValue(undefined);
      const info = vi.spyOn(console, 'log').mockReturnValue(undefined);
      const config = {
        TOKEN: { isSensitive: true },
        OPTIONAL: { isSensitive: true },
        PIN: { value: '1234', isSensitive: true },
        // varlock reports an error, and still has the value.
        DOOR_CODE: { value: 482_913, isSensitive: true },
        ALLOWED: { value: '1234', isSensitive: true, preventLeaks: false },
        PORT: {},
      };
      const configItems = {
        TOKEN: 'Value is required',
        PORT: 'Value is required',
        DOOR_CODE: 'a number value cannot be sensitive',
      };
      expect(reportScan(options(), { ...graph, config, errors: { configItems } })).toBe(0);
      const output = error.mock.calls.flat().join('\n');
      expect(output).toContain('The scan does not look for TOKEN, because');
      expect(output).toContain('The scan does not look for OPTIONAL: no value here.');
      expect(output).toContain('The scan does not look for PIN, DOOR_CODE: ');
      // Not `pass`: the scan checked nothing.
      expect(output).toContain('The scan had no value to look for.');
      expect(info).not.toHaveBeenCalled();
    });

    it('says which secrets of other environments it does not look for', () => {
      const error = vi.spyOn(console, 'error').mockReturnValue(undefined);
      vi.spyOn(console, 'log').mockReturnValue(undefined);
      const texts = ['API_KEY=exec("op read x")', 'TOKENS=[one, two]', 'PORT=$OTHER', 'NAME=plain'];
      // The scan has the values of this file from varlock.
      write('.env.local', texts.join('\n'));
      graph.config.TOKENS = { value: ['a-long-entry-1', 'a-long-entry-2'], isSensitive: true };
      write('.env.production.local', texts.join('\n'));
      expect(reportScan(options({ targets: ['src/clean.ts'] }), graph)).toBe(0);
      expect(error.mock.calls.map(([, message]) => String(message))).toEqual([
        'The scan does not look for API_KEY, TOKENS in .env.production.local, because varlock has to resolve the value. Scan with `--env production` too.',
      ]);
    });

    it('fails when it cannot read a file that it should scan', () => {
      const error = vi.spyOn(console, 'error').mockReturnValue(undefined);
      vi.spyOn(fs, 'openSync').mockImplementation(() => {
        throw new Error('EACCES');
      });
      expect(reportScan(options({ targets: ['src/clean.ts'] }), graph)).toBe(1);
      expect(error.mock.calls.flat().join('\n')).toContain('could not read src/clean.ts');
    });

    it('decodes a staged UTF-16 file', () => {
      write('prod.txt', Buffer.from(`\uFEFFAPI_KEY=${SECRET}`, 'utf16le'));
      git('add', 'prod.txt');
      expect(leaks({ staged: true })).toEqual(['prod.txt']);
    });
  });

  it('needs a Git repository for the staged files', () => {
    expect(() => scan({ staged: true })).toThrow(/^Git failed: ./);
  });

  it('walks a directory outside a Git repository', () => {
    write('.env.schema', `API_KEY=${SECRET}\n`);
    write('.env.example', `API_KEY=${SECRET}\n`);
    write('dist/app.js', SECRET);
    write('node_modules/pkg/index.js', SECRET);
    write('.env.production.local', 'API_KEY=sk_live_of_production\n');
    write('.env.test', 'API_KEY=sk_test_dummy\n');
    write('dist/other.js', 'sk_live_of_production');
    expect(leaks()).toEqual(['.env.example', '.env.schema', 'dist/app.js', 'dist/other.js']);
  });

  it('finds an env of varlock freeze that is not encrypted', () => {
    write('.varlock-frozen-env', '{"config":{}}');
    expect(scan().frozen).toEqual([path.join(dir, '.varlock-frozen-env')]);
    write('.varlock-frozen-env', 'varlock:v1:abc');
    expect(scan().frozen).toEqual([]);
  });

  // Windows needs a privilege for a symbolic link and has no such file modes.
  // The root user can read every file.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'names what it cannot read, and does not follow symbolic links',
    () => {
      write('data/file', SECRET);
      write('secret.txt', SECRET);
      fs.symlinkSync('../', path.join(dir, 'data', 'loop'));
      fs.symlinkSync('.env.local', path.join(dir, 'link'));
      fs.chmodSync(path.join(dir, 'data'), 0o000);
      fs.chmodSync(path.join(dir, 'secret.txt'), 0o000);
      const { leaks: found, unreadable } = scan();
      fs.chmodSync(path.join(dir, 'data'), 0o700);
      expect(found).toEqual([]);
      expect(unreadable).toEqual([path.join(dir, 'data'), path.join(dir, 'secret.txt')]);
      fs.chmodSync(path.join(dir, 'secret.txt'), 0o600);
      expect(leaks()).toEqual(['data/file', 'secret.txt']);
      // An env file of another environment is no reason to stop each commit.
      const warn = vi.spyOn(console, 'error').mockReturnValue(undefined);
      write('.env.staging.local', '');
      fs.chmodSync(path.join(dir, '.env.staging.local'), 0o000);
      fs.symlinkSync('../.env', path.join(dir, '.env.test.local'));
      expect(reportScan(options({ targets: ['.env.schema'] }), graph)).toBe(0);
      expect(warn.mock.calls.flat().join('\n')).toContain(
        'The scan does not look for the values in .env.staging.local, because it cannot read the file.',
      );
    },
  );
});
