import type { SpawnSyncReturns } from 'node:child_process';
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HOOK_STUB_SCRIPT,
  SUPPORTED_GIT_HOOK_NAMES,
  disable,
  enable,
  hookScript,
  install,
  isHooksUserDisabled,
  resolveHooksDir,
  resolveHooksLocation,
  status,
} from '../hooks.ts';

// Unmodified upstream dispatcher; retained to verify safe migration against real Husky output.
const HUSKY_DISPATCHER = readFileSync(new URL('./fixtures/husky-9.1.7/h', import.meta.url), 'utf8');

function runCommit(
  cwd: string,
  message = 'test',
  ...gitOptions: Array<string>
): SpawnSyncReturns<string> {
  return spawnSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...gitOptions,
      'commit',
      '--allow-empty',
      '-m',
      message,
    ],
    { cwd, encoding: 'utf8' },
  );
}

function getHooksPath(): string {
  return execFileSync('git', ['config', '--get', 'core.hooksPath'], { encoding: 'utf8' }).trim();
}

function countDirnameCalls(script: string): number {
  // Count nested dirname calls in the `d=...` line
  const match = script.match(/^d=(.+)$/m);
  if (!match) {
    return 0;
  }
  return (match[1].match(/dirname/g) ?? []).length;
}

// bash reads a sourced file whole, so it never shows #3567. Run hooks with dash
// where it exists: macOS has /bin/dash, and Debian or Ubuntu use it as /bin/sh.
function envWithDashAsSh(tmp: string): NodeJS.ProcessEnv {
  const dash = ['/bin/dash', '/usr/bin/dash'].find((path) => existsSync(path));
  if (!dash) {
    return process.env;
  }
  const bin = join(tmp, '.git', 'test-bin');
  mkdirSync(bin);
  symlinkSync(dash, join(bin, 'sh'));
  return { ...process.env, PATH: `${bin}:${process.env.PATH}` };
}

function commitPostCheckoutHook(tmp: string, lines: Array<string>): void {
  writeFileSync(
    join(tmp, '.vite-hooks', 'post-checkout'),
    ['#!/usr/bin/env sh', ...lines, ''].join('\n'),
    { mode: 0o755 },
  );
  execSync('git add -A', { cwd: tmp, stdio: 'ignore' });
  // On an unborn HEAD, `git checkout -b` does not update the worktree and
  // does not run post-checkout.
  expect(runCommit(tmp, 'init').status).toBe(0);
}

// `spawnSync` reads PATH on each call, so a PATH of one directory hides the real git.
function withOnlyPath<T>(prepare: (bin: string) => void, run: () => T): T {
  const bin = mkdtempSync(join(tmpdir(), 'hooks-git-bin-'));
  const previousPath = process.env.PATH;
  try {
    prepare(bin);
    process.env.PATH = bin;
    return run();
  } finally {
    process.env.PATH = previousPath;
    rmSync(bin, { recursive: true, force: true });
  }
}

function withoutGit<T>(run: () => T): T {
  return withOnlyPath(() => {}, run);
}

// macOS CI runners can stall these tests for several seconds: git runs hook
// stubs that install() has just written, macOS checks each new executable on
// its first run, and those checks queue behind other new executables on the
// machine.
describe('install', { timeout: 15_000 }, () => {
  it.skipIf(process.platform === 'win32')(
    'should create _/pre-commit but not pre-commit in hooks dir root',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-test-'));
      const originalCwd = process.cwd();
      try {
        // Set up a temporary git repo
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);

        const hooksDir = '.vite-hooks';
        const result = install(hooksDir);
        expect(result.isError).toBe(false);

        // install() creates the internal shim at _/pre-commit
        expect(existsSync(join(tmp, hooksDir, '_', 'pre-commit'))).toBe(true);
        // install() does NOT create pre-commit at the hooks dir root
        expect(existsSync(join(tmp, hooksDir, 'pre-commit'))).toBe(false);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps unchanged hook files and replaces a stale dispatcher atomically',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-atomic-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);

        const dispatcherPath = join(tmp, '.vite-hooks', '_', 'h');
        expect(install('.vite-hooks').isError).toBe(false);
        const dispatcher = statSync(dispatcherPath);
        const stubPath = join(tmp, '.vite-hooks', '_', 'pre-commit');
        const stubInode = statSync(stubPath).ino;
        const mtime = new Date('2000-01-01T00:00:00Z');
        utimesSync(dispatcherPath, mtime, mtime);
        utimesSync(stubPath, mtime, mtime);

        expect(install('.vite-hooks').isError).toBe(false);
        expect(statSync(dispatcherPath)).toMatchObject({ ino: dispatcher.ino, mtime });
        expect(statSync(stubPath)).toMatchObject({ ino: stubInode, mtime });

        // A hook shell that has the old file open keeps reading the old file.
        writeFileSync(dispatcherPath, Buffer.alloc(dispatcher.size));
        expect(install('.vite-hooks').isError).toBe(false);
        const replacedDispatcher = statSync(dispatcherPath);
        expect(replacedDispatcher.ino).not.toBe(dispatcher.ino);
        expect(replacedDispatcher.mode & 0o777).toBe(0o755);
        expect(readFileSync(dispatcherPath, 'utf8')).toBe(hookScript('.vite-hooks'));
        expect(statSync(stubPath)).toMatchObject({ ino: stubInode, mtime });
        expect(
          readdirSync(join(tmp, '.vite-hooks', '_')).filter((name) => name.endsWith('.tmp')),
        ).toEqual([]);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps a hook running when vp config replaces an older dispatcher during the hook',
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-replace-old-'));
      const originalCwd = process.cwd();
      let waitForHook: Promise<Array<unknown>> | undefined;
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);
        expect(install('.vite-hooks').isError).toBe(false);
        // vite-plus 1.8.0 and earlier wrote a dispatcher without the brace group
        // and without a final newline. A shell reads more of it after the hook.
        writeFileSync(
          join(tmp, '.vite-hooks', '_', 'h'),
          [
            '#!/usr/bin/env sh',
            'n=$(basename "$0")',
            's=$(dirname "$(dirname "$0")")/$n',
            '[ ! -f "$s" ] && exit 0',
            'sh -e "$s" "$@"',
            'c=$?',
            'exit $c',
          ].join('\n'),
        );
        // The hook stops until the test runs `vp config`, as `pnpm install`
        // with `prepare: vp config` does in a post-checkout hook.
        commitPostCheckoutHook(tmp, [
          ': > .git/hook-started',
          'i=0',
          'while [ ! -f .git/hook-release ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done',
        ]);

        const checkout = spawn('git', ['checkout', '-b', 'other'], {
          cwd: tmp,
          env: envWithDashAsSh(tmp),
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        checkout.stderr.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
        });
        const closed = once(checkout, 'close');
        waitForHook = closed;
        const deadline = Date.now() + 10_000;
        while (!existsSync(join(tmp, '.git', 'hook-started')) && Date.now() < deadline) {
          await delay(20);
        }
        expect(existsSync(join(tmp, '.git', 'hook-started'))).toBe(true);

        expect(install('.vite-hooks').isError).toBe(false);
        writeFileSync(join(tmp, '.git', 'hook-release'), '');
        const [code] = await closed;

        expect(stderr).not.toMatch(/error|illegal/i);
        expect(code).toBe(0);
      } finally {
        if (waitForHook) {
          // When an assertion fails before the release, end the hook before the cleanup.
          writeFileSync(join(tmp, '.git', 'hook-release'), '');
          await waitForHook;
        }
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.skipIf(process.platform === 'win32')(
    'keeps a hook running when an older vp config rewrites the dispatcher in place',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-rewrite-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);
        expect(install('.vite-hooks').isError).toBe(false);

        // vite-plus 1.8.0 and earlier write in place, for example after a checkout
        // of a branch that pins one. The new bytes are not valid shell, so the
        // checkout fails if the shell reads the dispatcher after the hook.
        commitPostCheckoutHook(tmp, ["printf '%2048s' '' | tr ' ' ')' > .vite-hooks/_/h"]);

        const checkout = spawnSync('git', ['checkout', '-b', 'other'], {
          cwd: tmp,
          encoding: 'utf8',
          env: envWithDashAsSh(tmp),
        });
        expect(checkout.stderr).not.toMatch(/error|illegal/i);
        expect(checkout.status).toBe(0);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('skips install when VP_GIT_HOOKS=0', () => {
    const prev = process.env.VP_GIT_HOOKS;
    process.env.VP_GIT_HOOKS = '0';
    try {
      const result = install('.vite-hooks');
      expect(result).toEqual({ message: 'skip install (git hooks disabled)', isError: false });
    } finally {
      if (prev === undefined) {
        delete process.env.VP_GIT_HOOKS;
      } else {
        process.env.VP_GIT_HOOKS = prev;
      }
    }
  });

  it('skips install when deprecated VITE_GIT_HOOKS=0', () => {
    const prev = process.env.VITE_GIT_HOOKS;
    process.env.VITE_GIT_HOOKS = '0';
    try {
      const result = install('.vite-hooks');
      expect(result).toEqual({ message: 'skip install (git hooks disabled)', isError: false });
    } finally {
      if (prev === undefined) {
        delete process.env.VITE_GIT_HOOKS;
      } else {
        process.env.VITE_GIT_HOOKS = prev;
      }
    }
  });

  it('rejects an absolute hooks directory', () => {
    expect(install(resolve(tmpdir(), 'external-hooks'))).toEqual({
      message: 'absolute hooks directory not allowed',
      isError: true,
    });
  });

  it.each(['', '.', './'])('rejects the project root as hooks directory: %j', (hooksDir) => {
    expect(install(hooksDir)).toEqual({
      message: 'hooks directory must be a project subdirectory',
      isError: true,
    });
  });

  it.skipIf(process.platform === 'win32')('does not replace an existing Husky hooks path', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-path-test-'));
    const originalCwd = process.cwd();
    try {
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      execSync('git config core.hooksPath .husky/_', { cwd: tmp });
      mkdirSync(join(tmp, '.husky'));
      writeFileSync(join(tmp, '.husky', 'pre-commit'), 'npm test\n');
      writeFileSync(join(tmp, 'package.json'), '{}');
      mkdirSync(join(tmp, '.vite-hooks'));
      writeFileSync(join(tmp, '.vite-hooks', 'pre-commit'), 'npm test\n');
      process.chdir(tmp);

      expect(install()).toEqual({
        message: expect.stringContaining('because core.hooksPath is still ".husky/_"'),
        isError: false,
      });
      expect(execSync('git config --local core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
        '.husky/_',
      );
      expect(readFileSync(join(tmp, '.husky', 'pre-commit'), 'utf8')).toBe('npm test\n');
      expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each([
    ['.husky', '.vite-hooks', 'missing'],
    ['.husky', '.vite-hooks', 'empty'],
    ['.husky/_', '.vite-hooks', 'missing'],
    ['.husky/_', '.vite-hooks', 'empty'],
    ['./.husky/_/', '.vite-hooks', 'empty'],
    ['.husky/_', '.custom-hooks', 'empty'],
    ['.husky/_', 'packages/app/.vite-hooks', 'empty'],
  ])(
    'recovers %s after migration to %s when the old directory is %s',
    (hooksPath, hooksDir, state) => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-migration-'));
      const originalCwd = process.cwd();
      try {
        execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
        execFileSync('git', ['config', 'core.hooksPath', hooksPath], { cwd: tmp });
        writeFileSync(
          join(tmp, 'package.json'),
          JSON.stringify({ scripts: { prepare: 'vp config' } }),
        );
        if (state === 'empty') {
          mkdirSync(join(tmp, hooksPath), { recursive: true });
        }
        mkdirSync(join(tmp, hooksDir), { recursive: true });
        writeFileSync(join(tmp, hooksDir, 'commit-msg'), 'exit 1\n');
        process.chdir(tmp);
        expect(install(hooksDir)).toEqual({ message: '', isError: false });
        expect(
          execFileSync('git', ['config', '--get', 'core.hooksPath'], {
            encoding: 'utf8',
          }).trim(),
        ).toBe(`${hooksDir}/_`);
        const commit = runCommit(tmp);
        expect(commit.status).toBe(1);
        expect(commit.stdout + commit.stderr).toContain('commit-msg script failed');
        expect(enable().isError).toBe(false);
        expect(install()).toEqual({ message: '', isError: false });
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  describe('leftover files that Husky generated', () => {
    const huskyStub = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"';
    let tmp: string;
    let internal: string;
    let files: Record<string, string>;
    const originalCwd = process.cwd();

    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-generated-'));
      execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
      execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: tmp });
      writeFileSync(
        join(tmp, 'package.json'),
        JSON.stringify({ scripts: { prepare: 'vp config' } }),
      );
      internal = join(tmp, '.husky', '_');
      mkdirSync(internal, { recursive: true });
      files = {
        h: HUSKY_DISPATCHER,
        'husky.sh': readFileSync(
          new URL('./fixtures/husky-9.1.7/husky.sh', import.meta.url),
          'utf8',
        ),
        '.gitignore': '*',
        ...Object.fromEntries(SUPPORTED_GIT_HOOK_NAMES.map((name) => [name, huskyStub])),
      };
      for (const [name, contents] of Object.entries(files)) {
        writeFileSync(join(internal, name), contents);
      }
      mkdirSync(join(tmp, '.vite-hooks'));
      writeFileSync(join(tmp, '.vite-hooks', 'pre-commit'), 'exit 0\n');
      process.chdir(tmp);
    });

    afterEach(() => {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    });

    it.each([
      ['install', install],
      ['enable', enable],
    ])('are replaced automatically by %s and preserved', (_name, setup) => {
      const result = setup();

      expect(result.isError).toBe(false);
      expect(result.message).not.toContain('--replace-husky');
      expect(getHooksPath()).toBe('.vite-hooks/_');
      for (const [name, contents] of Object.entries(files)) {
        expect(readFileSync(join(internal, name), 'utf8')).toBe(contents);
      }
      expect(install()).toEqual({ message: '', isError: false });
    });

    it.each([
      ['a changed hook stub', '.husky/_/pre-commit', `${huskyStub}\nnpm test\n`],
      ['a hook stub of Husky 9.0', '.husky/_/pre-commit', '#!/usr/bin/env sh\n. "${0%/*}/h"'],
      ['a changed dispatcher', '.husky/_/h', `${HUSKY_DISPATCHER}\nnpm test\n`],
      ['an unknown file', '.husky/_/helper.sh', 'npm test\n'],
      ['a project hook', '.husky/pre-push', 'npm test\n'],
    ])('require explicit replacement next to %s', (_name, file, contents) => {
      writeFileSync(join(tmp, file), contents);

      for (const setup of [install, enable]) {
        const skipped = setup();
        expect(skipped.isError).toBe(false);
        expect(skipped.message).toContain(
          'Vite+ hooks at .vite-hooks are not running in this clone',
        );
        expect(skipped.message).toContain('vp hooks enable --replace-husky');
        expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
      }
      const replacement = enable(undefined, { replaceHusky: true });
      expect(replacement.isError).toBe(false);
      expect(replacement.message).toContain('Old Husky files were preserved');
      expect(replacement.message).toContain('no longer run');
      expect(getHooksPath()).toBe('.vite-hooks/_');
      expect(readFileSync(join(tmp, file), 'utf8')).toBe(contents);
    });

    it('require explicit replacement when a hook stub was renamed to disable the hook', () => {
      const disabled = join(internal, 'pre-commit.disabled');
      renameSync(join(internal, 'pre-commit'), disabled);

      for (const setup of [install, enable]) {
        expect(setup().message).toContain('vp hooks enable --replace-husky');
        expect(getHooksPath()).toBe('.husky/_');
      }
      expect(enable(undefined, { replaceHusky: true }).message).toContain('no longer run');
      expect(getHooksPath()).toBe('.vite-hooks/_');
      expect(readFileSync(disabled, 'utf8')).toBe(huskyStub);
    });

    // Windows has no read bit to remove, and root can read every file.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'require explicit replacement next to an unreadable file',
      () => {
        chmodSync(join(internal, 'husky.sh'), 0o000);

        expect(install().message).toContain('vp hooks enable --replace-husky');
        expect(enable(undefined, { replaceHusky: true }).message).toContain('no longer run');
        expect(getHooksPath()).toBe('.vite-hooks/_');
      },
    );
  });

  it('requires explicit replacement even for an empty nested directory under .husky', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-nested-empty-'));
    const originalCwd = process.cwd();
    try {
      execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
      execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: tmp });
      writeFileSync(join(tmp, 'package.json'), '{}');
      mkdirSync(join(tmp, '.husky', '_'), { recursive: true });
      mkdirSync(join(tmp, '.vite-hooks'));
      writeFileSync(join(tmp, '.vite-hooks', 'pre-commit'), 'exit 0\n');
      process.chdir(tmp);
      expect(install().message).toContain(
        'Vite+ hooks at .vite-hooks are not running in this clone',
      );
      expect(enable(undefined, { replaceHusky: true }).message).toContain(
        'Replaced core.hooksPath ".husky"',
      );
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(['.vite-hooks', '.custom-hooks'])(
    'explicitly replaces custom Husky checks with migrated checks in %s',
    (dir) => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-replace-'));
      const originalCwd = process.cwd();
      try {
        execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
        execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: tmp });
        writeFileSync(join(tmp, 'package.json'), '{}');
        mkdirSync(join(tmp, '.husky', '_'), { recursive: true });
        const old = join(tmp, '.husky', '_', 'pre-commit');
        const original = '#!/bin/sh\necho original-check-rejected >&2\nexit 1\n';
        writeFileSync(old, original, { mode: 0o755 });
        mkdirSync(join(tmp, dir));
        writeFileSync(join(tmp, dir, 'commit-msg'), 'echo migrated-check-rejected >&2\nexit 1\n');
        process.chdir(tmp);
        const before = runCommit(tmp);
        expect(before.status).toBe(1);
        expect(before.stderr).toContain('original-check-rejected');
        const replacement = enable(dir, { replaceHusky: true });
        expect(replacement.isError).toBe(false);
        expect(replacement.message).toContain('no longer run');
        expect(readFileSync(old, 'utf8')).toBe(original);
        const after = runCommit(tmp);
        expect(after.status).toBe(1);
        expect(after.stderr).toContain('migrated-check-rejected');
        expect(after.stderr).not.toContain('original-check-rejected');
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it
    .skipIf(process.platform === 'win32')
    .each(['custom supported hook', 'symlinked hook', 'custom dispatcher'])(
    'preserves a rejecting %s during install and enable',
    (kind) => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-custom-husky-'));
      const originalCwd = process.cwd();
      try {
        execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
        execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: tmp });
        writeFileSync(
          join(tmp, 'package.json'),
          JSON.stringify({ scripts: { prepare: 'vp config' } }),
        );
        const internal = join(tmp, '.husky', '_');
        mkdirSync(internal, { recursive: true });
        const rejectingScript = '#!/bin/sh\necho "original hook rejected" >&2\nexit 1\n';
        writeFileSync(join(internal, 'h'), HUSKY_DISPATCHER);
        const hook = join(internal, 'pre-commit');
        if (kind === 'symlinked hook') {
          const external = join(tmp, 'reject-commit');
          writeFileSync(external, rejectingScript, { mode: 0o755 });
          symlinkSync(external, hook);
        } else if (kind === 'custom dispatcher') {
          writeFileSync(hook, HOOK_STUB_SCRIPT, { mode: 0o755 });
          writeFileSync(join(internal, 'h'), rejectingScript);
        } else {
          writeFileSync(hook, rejectingScript, { mode: 0o755 });
        }
        mkdirSync(join(tmp, '.vite-hooks'));
        writeFileSync(join(tmp, '.vite-hooks', 'commit-msg'), 'exit 0\n');
        process.chdir(tmp);
        function assertCommitRejected(): void {
          const result = runCommit(tmp);
          expect(result.status).toBe(1);
          expect(result.stderr).toContain('original hook rejected');
        }
        assertCommitRejected();
        for (const setup of [install, enable]) {
          expect(setup()).toEqual({
            message: expect.stringContaining(
              kind === 'symlinked hook'
                ? 'core.hooksPath is already set to ".husky/_", skipping'
                : 'because core.hooksPath is still ".husky/_"',
            ),
            isError: false,
          });
          expect(
            execFileSync('git', ['config', '--get', 'core.hooksPath'], {
              encoding: 'utf8',
            }).trim(),
          ).toBe('.husky/_');
          expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
          assertCommitRejected();
        }
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['production Husky dependency', { dependencies: { husky: '^9.0.0' } }],
    ['Husky dependency', { devDependencies: { husky: '^9.0.0' } }],
    ['optional Husky dependency', { optionalDependencies: { husky: '^9.0.0' } }],
    ['peer Husky dependency', { peerDependencies: { husky: '^9.0.0' } }],
    ['Husky prepare script', { scripts: { prepare: 'husky' } }],
    ['legacy Husky config', { husky: { hooks: { 'pre-commit': 'npm test' } } }],
  ])('preserves a Husky path with %s', (_name, pkg) => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-active-husky-'));
    const originalCwd = process.cwd();
    try {
      execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
      execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: tmp });
      writeFileSync(join(tmp, 'package.json'), JSON.stringify(pkg));
      mkdirSync(join(tmp, '.vite-hooks'));
      writeFileSync(join(tmp, '.vite-hooks', 'pre-commit'), 'exit 1\n');
      process.chdir(tmp);

      expect(install().message).toContain('core.hooksPath is already set to ".husky/_", skipping');
      expect(enable(undefined, { replaceHusky: true }).message).toContain('skipping');
      expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each([
    ['.husky', 'reference-transaction'],
    ['.husky', 'post-index-change'],
    ['.husky', 'pre-receive'],
    ['.husky/_', 'reference-transaction'],
    ['.husky/_', 'post-index-change'],
    ['.husky/_', 'pre-receive'],
  ])('preserves an existing %s/%s hook outside the supported-name list', (hooksPath, hook) => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-other-husky-hook-'));
    const originalCwd = process.cwd();
    try {
      execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
      execFileSync('git', ['config', 'core.hooksPath', hooksPath], { cwd: tmp });
      writeFileSync(join(tmp, 'package.json'), '{}');
      mkdirSync(join(tmp, '.vite-hooks'));
      writeFileSync(join(tmp, '.vite-hooks', 'pre-commit'), 'exit 0\n');
      mkdirSync(join(tmp, hooksPath), { recursive: true });
      const oldHook = join(tmp, hooksPath, hook);
      writeFileSync(oldHook, '#!/bin/sh\necho "original hook rejected" >&2\nexit 1\n');
      chmodSync(oldHook, 0o755);
      process.chdir(tmp);

      const runHook = () => spawnSync('git', ['hook', 'run', hook], { encoding: 'utf8' });
      const before = runHook();
      expect(before.status).toBe(1);
      expect(before.stderr).toContain('original hook rejected');
      expect(install()).toEqual({
        message: expect.stringContaining(`because core.hooksPath is still "${hooksPath}"`),
        isError: false,
      });
      const after = runHook();
      expect(after.status).toBe(1);
      expect(after.stderr).toContain('original hook rejected');
      expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each(['original', 'linked'])(
    'does not replace shared Husky config from a migrated %s worktree',
    (migratedWorktree) => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-shared-config-'));
      const original = join(tmp, 'original');
      const linked = join(tmp, 'linked');
      const originalCwd = process.cwd();
      try {
        mkdirSync(original);
        execFileSync('git', ['init'], { cwd: original, stdio: 'ignore' });
        expect(runCommit(original, 'initial').status).toBe(0);
        execFileSync('git', ['worktree', 'add', '-b', 'linked', linked], {
          cwd: original,
          stdio: 'ignore',
        });
        const migrated = migratedWorktree === 'original' ? original : linked;
        const unmigrated = migratedWorktree === 'original' ? linked : original;
        execFileSync('git', ['config', '--local', 'core.hooksPath', '.husky'], { cwd: original });
        writeFileSync(join(migrated, 'package.json'), '{}');
        mkdirSync(join(migrated, '.vite-hooks'));
        writeFileSync(join(migrated, '.vite-hooks', 'pre-commit'), 'exit 0\n');
        writeFileSync(
          join(unmigrated, 'package.json'),
          JSON.stringify({ devDependencies: { husky: '*' } }),
        );
        mkdirSync(join(unmigrated, '.husky'));
        const oldHook = join(unmigrated, '.husky', 'pre-commit');
        writeFileSync(oldHook, '#!/bin/sh\necho "unmigrated hook rejected" >&2\nexit 1\n');
        chmodSync(oldHook, 0o755);
        expect(runCommit(unmigrated, 'rejected').status).toBe(1);
        process.chdir(migrated);

        expect(install()).toEqual({
          message: 'core.hooksPath is already set to ".husky", skipping',
          isError: false,
        });
        expect(enable(undefined, { replaceHusky: true }).message).toContain('skipping');
        expect(
          execFileSync('git', ['config', '--local', 'core.hooksPath'], { encoding: 'utf8' }).trim(),
        ).toBe('.husky');
        const after = runCommit(unmigrated, 'rejected');
        expect(after.status).toBe(1);
        expect(after.stderr).toContain('unmigrated hook rejected');
        expect(existsSync(join(migrated, '.vite-hooks', '_'))).toBe(false);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32').each(['.husky', '.husky/_'])(
    'preserves a symlinked Husky directory at %s',
    (linkedDir) => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-symlink-'));
      const originalCwd = process.cwd();
      try {
        execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
        execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: tmp });
        writeFileSync(join(tmp, 'package.json'), '{}');
        mkdirSync(join(tmp, '.vite-hooks'));
        writeFileSync(join(tmp, '.vite-hooks', 'pre-commit'), 'exit 1\n');
        mkdirSync(join(tmp, 'external'));
        if (linkedDir === '.husky/_') {
          mkdirSync(join(tmp, '.husky'));
        }
        symlinkSync(join(tmp, 'external'), join(tmp, linkedDir), 'dir');
        process.chdir(tmp);

        expect(install().message).toContain(
          'core.hooksPath is already set to ".husky/_", skipping',
        );
        expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each([
    'custom hooks path',
    'worktree-scoped Husky path',
    'global Husky path',
    'missing manifest',
    'invalid manifest',
    'no migrated hook',
    'disabled hooks',
    'Husky in an ancestor manifest',
  ])('does not reclaim a Husky setup with %s', (scenario) => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-preserve-'));
    const originalCwd = process.cwd();
    const oldGlobal = process.env.GIT_CONFIG_GLOBAL;
    try {
      execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
      let hooksPath = '.husky/_';
      if (scenario === 'custom hooks path') {
        hooksPath = '.husky/custom';
      }
      execFileSync('git', ['config', '--local', 'core.hooksPath', hooksPath], { cwd: tmp });
      writeFileSync(join(tmp, 'package.json'), '{}');
      mkdirSync(join(tmp, '.vite-hooks'));
      writeFileSync(join(tmp, '.vite-hooks', 'pre-commit'), 'exit 1\n');
      process.chdir(tmp);
      if (scenario === 'worktree-scoped Husky path') {
        execFileSync('git', ['config', 'extensions.worktreeConfig', 'true']);
        execFileSync('git', ['config', '--worktree', 'core.hooksPath', hooksPath]);
      } else if (scenario === 'global Husky path') {
        process.env.GIT_CONFIG_GLOBAL = join(tmp, 'global-config');
        execFileSync('git', ['config', '--global', 'core.hooksPath', hooksPath]);
        execFileSync('git', ['config', '--local', '--unset', 'core.hooksPath']);
      } else if (scenario === 'missing manifest') {
        rmSync(join(tmp, 'package.json'));
      } else if (scenario === 'invalid manifest') {
        writeFileSync(join(tmp, 'package.json'), '{');
      } else if (scenario === 'no migrated hook') {
        rmSync(join(tmp, '.vite-hooks', 'pre-commit'));
      } else if (scenario === 'disabled hooks') {
        execFileSync('git', ['config', 'vp.hooks.disabled', 'true']);
      } else if (scenario === 'Husky in an ancestor manifest') {
        writeFileSync(
          join(tmp, 'package.json'),
          JSON.stringify({ devDependencies: { husky: '*' } }),
        );
        const sub = join(tmp, 'packages', 'app');
        mkdirSync(join(sub, '.vite-hooks'), { recursive: true });
        writeFileSync(join(sub, 'package.json'), '{}');
        writeFileSync(join(sub, '.vite-hooks', 'pre-commit'), 'exit 1\n');
        process.chdir(sub);
      }

      expect(install().isError).toBe(false);
      const enableMessage =
        scenario === 'disabled hooks'
          ? undefined
          : enable(undefined, { replaceHusky: true }).message;
      expect(enableMessage?.includes('skipping')).toBe(
        scenario === 'disabled hooks' ? undefined : true,
      );
      expect(
        execFileSync('git', ['config', '--get', 'core.hooksPath'], { encoding: 'utf8' }).trim(),
      ).toBe(hooksPath);
      expect(existsSync(join(process.cwd(), '.vite-hooks', '_'))).toBe(false);
    } finally {
      if (oldGlobal === undefined) {
        delete process.env.GIT_CONFIG_GLOBAL;
      } else {
        process.env.GIT_CONFIG_GLOBAL = oldGlobal;
      }
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'explains why --replace-husky skipped for each failing precondition while leaving install() bare',
    () => {
      const cases: Array<{
        name: string;
        setup: (tmp: string) => void;
        expectedReason: string;
      }> = [
        {
          name: 'worktree-scoped core.hooksPath',
          setup: (tmp) => {
            execFileSync('git', ['config', 'extensions.worktreeConfig', 'true'], { cwd: tmp });
            execFileSync('git', ['config', '--worktree', 'core.hooksPath', '.husky/_'], {
              cwd: tmp,
            });
          },
          expectedReason: 'core.hooksPath is not configured in local git config',
        },
        {
          name: 'multiple worktrees',
          setup: (tmp) => {
            expect(runCommit(tmp, 'initial').status).toBe(0);
            execFileSync('git', ['worktree', 'add', '-b', 'linked', join(tmp, 'linked')], {
              cwd: tmp,
              stdio: 'ignore',
            });
          },
          expectedReason: 'repository has multiple git worktrees sharing git config',
        },
        {
          name: 'symlinked .husky directory',
          setup: (tmp) => {
            mkdirSync(join(tmp, 'external'));
            symlinkSync(join(tmp, 'external'), join(tmp, '.husky'), 'dir');
          },
          expectedReason:
            'existing Husky directory contains unsupported links or nested directories',
        },
        {
          name: 'nested directory inside .husky',
          setup: (tmp) => {
            mkdirSync(join(tmp, '.husky', 'nested'), { recursive: true });
          },
          expectedReason:
            'existing Husky directory contains unsupported links or nested directories',
        },
        {
          name: 'no supported hook script in .vite-hooks',
          setup: (tmp) => {
            rmSync(join(tmp, '.vite-hooks', 'pre-commit'));
          },
          expectedReason:
            'no hook scripts found in .vite-hooks yet (add .vite-hooks/pre-commit or other migrated hooks first)',
        },
        {
          name: 'missing root package.json',
          setup: (tmp) => {
            rmSync(join(tmp, 'package.json'));
          },
          expectedReason: 'package.json not found at repository root',
        },
        {
          name: 'husky still referenced in package.json',
          setup: (tmp) => {
            writeFileSync(
              join(tmp, 'package.json'),
              JSON.stringify({ devDependencies: { husky: '^9.0.0' } }),
            );
          },
          expectedReason:
            'package.json still references "husky" (remove husky from dependencies, config, and scripts first)',
        },
      ];

      for (const testCase of cases) {
        const tmp = mkdtempSync(join(tmpdir(), 'hooks-replace-husky-reason-'));
        const originalCwd = process.cwd();
        try {
          execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
          execFileSync('git', ['config', '--local', 'core.hooksPath', '.husky/_'], { cwd: tmp });
          writeFileSync(join(tmp, 'package.json'), '{}');
          mkdirSync(join(tmp, '.vite-hooks'));
          writeFileSync(join(tmp, '.vite-hooks', 'pre-commit'), 'exit 0\n');
          testCase.setup(tmp);
          process.chdir(tmp);

          expect(install(), testCase.name).toEqual({
            message: 'core.hooksPath is already set to ".husky/_", skipping',
            isError: false,
          });
          expect(enable(undefined, { replaceHusky: true }), testCase.name).toEqual({
            message: `core.hooksPath is already set to ".husky/_", skipping: ${testCase.expectedReason}`,
            isError: false,
          });
        } finally {
          process.chdir(originalCwd);
          rmSync(tmp, { recursive: true, force: true });
        }
      }
    },
  );

  it.each(['HUSKY', 'VP_GIT_HOOKS', 'VITE_GIT_HOOKS'])(
    'explicit replacement honors %s=0',
    (name) => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-replace-disabled-'));
      const originalCwd = process.cwd();
      const previous = process.env[name];
      try {
        execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
        execFileSync('git', ['config', 'core.hooksPath', '.husky/_'], { cwd: tmp });
        writeFileSync(join(tmp, 'package.json'), '{}');
        mkdirSync(join(tmp, '.vite-hooks'));
        writeFileSync(join(tmp, '.vite-hooks', 'pre-commit'), 'exit 0\n');
        process.chdir(tmp);
        process.env[name] = '0';
        expect(enable(undefined, { replaceHusky: true })).toEqual({
          message: 'skip install (git hooks disabled)',
          isError: false,
        });
        expect(
          execFileSync('git', ['config', '--get', 'core.hooksPath'], { encoding: 'utf8' }).trim(),
        ).toBe('.husky/_');
        expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
      } finally {
        if (previous === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = previous;
        }
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(['.husky', '.husky/_'])(
    'explicit replacement does not overwrite old files when --hooks-dir points into .husky (%s)',
    (oldPath) => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-replace-overlap-'));
      const originalCwd = process.cwd();
      try {
        execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
        execFileSync('git', ['config', 'core.hooksPath', oldPath], { cwd: tmp });
        writeFileSync(join(tmp, 'package.json'), '{}');
        mkdirSync(join(tmp, '.husky', '_'), { recursive: true });
        writeFileSync(join(tmp, '.husky', 'pre-commit'), 'exit 1\n');
        const dispatcher = join(tmp, '.husky', '_', 'h');
        writeFileSync(dispatcher, 'custom dispatcher\n');
        process.chdir(tmp);
        expect(enable('.husky', { replaceHusky: true })).toEqual({
          message:
            'Husky replacement requires a hooks directory outside .husky to preserve old files',
          isError: true,
        });
        expect(readFileSync(dispatcher, 'utf8')).toBe('custom dispatcher\n');
        expect(
          execFileSync('git', ['config', '--get', 'core.hooksPath'], { encoding: 'utf8' }).trim(),
        ).toBe(oldPath);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('refreshes an equivalent hooks path spelling', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-equivalent-path-test-'));
    const originalCwd = process.cwd();
    try {
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      execSync('git config core.hooksPath .custom-hooks/_', { cwd: tmp });
      process.chdir(tmp);

      expect(install('./.custom-hooks')).toEqual({ message: '', isError: false });
      expect(existsSync(join(tmp, '.custom-hooks', '_', 'pre-commit'))).toBe(true);
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not take the git config lock when nothing changes', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-config-lock-test-'));
    const originalCwd = process.cwd();
    try {
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      process.chdir(tmp);

      expect(install()).toEqual({ message: '', isError: false });
      const configPath = join(tmp, '.git', 'config');
      const configBefore = readFileSync(configPath, 'utf8');

      // Another worktree's `vp config` holds the shared lock.
      writeFileSync(`${configPath}.lock`, '');
      expect(install()).toEqual({ message: '', isError: false });
      expect(readFileSync(configPath, 'utf8')).toBe(configBefore);

      // A different spelling is a real write, so it still needs the lock.
      expect(install('./.vite-hooks').isError).toBe(true);
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('waits for a concurrent first run to release the git config lock', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-config-lock-wait-test-'));
    const originalCwd = process.cwd();
    try {
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      process.chdir(tmp);
      const lockPath = join(tmp, '.git', 'config.lock');
      writeFileSync(lockPath, '');

      // Another worktree's first `vp config` releases the shared lock soon.
      const holder = spawn(process.execPath, [
        '-e',
        `setTimeout(() => require('node:fs').rmSync(${JSON.stringify(lockPath)}), 200)`,
      ]);
      expect(install()).toEqual({ message: '', isError: false });
      await once(holder, 'exit');

      expect(execSync('git config --local core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
        '.vite-hooks/_',
      );
      expect(execSync('git config --local vp.hooks.prefix', { cwd: tmp }).toString().trim()).toBe(
        '.',
      );
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('accepts values that a concurrent first run wrote while it held the lock', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-config-lock-reread-test-'));
    const originalCwd = process.cwd();
    try {
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      process.chdir(tmp);
      const configPath = join(tmp, '.git', 'config');
      writeFileSync(`${configPath}.lock`, '');

      // The other run stores the same values but still holds the lock afterwards.
      const sameValues =
        '[core]\n\thooksPath = .vite-hooks/_\n[vp "hooks"]\n\tdir = .vite-hooks\n\tprefix = .\n';
      const writer = spawn(process.execPath, [
        '-e',
        `setTimeout(() => require('node:fs').appendFileSync(${JSON.stringify(configPath)}, ${JSON.stringify(sameValues)}), 100)`,
      ]);
      expect(install()).toEqual({ message: '', isError: false });
      await once(writer, 'exit');

      expect(existsSync(`${configPath}.lock`)).toBe(true);
      expect(execSync('git config --local core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
        '.vite-hooks/_',
      );
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not claim success over a worktree-scoped hooks path',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-worktree-path-test-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        execSync('git config extensions.worktreeConfig true', { cwd: tmp });
        execSync('git config --worktree core.hooksPath .worktree-hooks', { cwd: tmp });
        process.chdir(tmp);

        expect(install()).toEqual({
          message: 'core.hooksPath is already set to ".worktree-hooks", skipping',
          isError: false,
        });
        expect(existsSync(join(tmp, '.vite-hooks'))).toBe(false);
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          '.worktree-hooks',
        );
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not write through a symbolic dispatcher file',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-symlink-test-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        const externalFile = join(tmp, 'external-hook-runner');
        mkdirSync(join(tmp, '.vite-hooks', '_'), { recursive: true });
        writeFileSync(externalFile, 'keep me\n');
        symlinkSync(externalFile, join(tmp, '.vite-hooks', '_', 'h'));
        process.chdir(tmp);

        expect(install()).toEqual({
          message: 'symbolic hook path ".vite-hooks/_/h" not allowed',
          isError: false,
        });
        expect(readFileSync(externalFile, 'utf8')).toBe('keep me\n');
        expect(() => execSync('git config --local --get core.hooksPath', { cwd: tmp })).toThrow(
          /Command failed: git config/,
        );
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not write through a hard-linked dispatcher file',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-hardlink-test-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        const externalFile = join(tmp, 'external-hook-runner');
        mkdirSync(join(tmp, '.vite-hooks', '_'), { recursive: true });
        writeFileSync(externalFile, 'keep me\n');
        linkSync(externalFile, join(tmp, '.vite-hooks', '_', 'h'));
        process.chdir(tmp);

        expect(install()).toEqual({
          message: 'multiply linked hook path ".vite-hooks/_/h" not allowed',
          isError: false,
        });
        expect(readFileSync(externalFile, 'utf8')).toBe('keep me\n');
        expect(() => execSync('git config --local --get core.hooksPath', { cwd: tmp })).toThrow(
          /Command failed: git config/,
        );
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')('restores executable dispatcher permissions', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-mode-test-'));
    const originalCwd = process.cwd();
    try {
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      const internalDir = join(tmp, '.vite-hooks', '_');
      mkdirSync(internalDir, { recursive: true });
      writeFileSync(join(internalDir, 'h'), 'stale\n');
      writeFileSync(join(internalDir, 'pre-commit'), HOOK_STUB_SCRIPT);
      chmodSync(join(internalDir, 'h'), 0o600);
      chmodSync(join(internalDir, 'pre-commit'), 0o600);
      process.chdir(tmp);

      expect(install()).toEqual({ message: '', isError: false });
      expect(statSync(join(internalDir, 'h')).mode & 0o777).toBe(0o755);
      expect(statSync(join(internalDir, 'pre-commit')).mode & 0o777).toBe(0o755);
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('enable / disable / status', () => {
  it.skipIf(process.platform === 'win32')(
    'enable installs dispatcher; disable tears down and persists preference; enable restores',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-lifecycle-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);

        const hooksDir = '.vite-hooks';
        mkdirSync(hooksDir, { recursive: true });
        writeFileSync(join(hooksDir, 'pre-commit'), 'vp staged\n');

        expect(enable(hooksDir).isError).toBe(false);
        expect(existsSync(join(tmp, hooksDir, '_', 'pre-commit'))).toBe(true);
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          '.vite-hooks/_',
        );
        expect(isHooksUserDisabled()).toBe(false);

        const disabled = disable(hooksDir);
        expect(disabled.isError).toBe(false);
        expect(disabled.message).toContain('Git hooks disabled');
        expect(existsSync(join(tmp, hooksDir, '_'))).toBe(false);
        expect(existsSync(join(tmp, hooksDir, 'pre-commit'))).toBe(true);
        expect(() => execSync('git config --get core.hooksPath', { cwd: tmp })).toThrow(
          /Command failed: git config/,
        );
        expect(isHooksUserDisabled()).toBe(true);

        // install (as vp config would) respects the preference
        expect(install(hooksDir)).toEqual({
          message: 'skip install (hooks disabled; run `vp hooks enable` to re-enable)',
          isError: false,
        });
        expect(existsSync(join(tmp, hooksDir, '_'))).toBe(false);

        expect(enable(hooksDir).isError).toBe(false);
        expect(existsSync(join(tmp, hooksDir, '_', 'pre-commit'))).toBe(true);
        expect(existsSync(join(tmp, hooksDir, 'pre-commit'))).toBe(true);
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          '.vite-hooks/_',
        );
        expect(isHooksUserDisabled()).toBe(false);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'enable clears duplicate disable-preference values',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-multi-disabled-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);
        execSync('git config --local --add vp.hooks.disabled true', { cwd: tmp });
        execSync('git config --local --add vp.hooks.disabled true', { cwd: tmp });
        expect(isHooksUserDisabled()).toBe(true);

        expect(enable().isError).toBe(false);
        expect(isHooksUserDisabled()).toBe(false);
        expect(() => execSync('git config --local --get vp.hooks.disabled', { cwd: tmp })).toThrow(
          /Command failed: git config/,
        );
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('disable keeps a `_` directory that Vite+ did not generate', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-disable-user-dir-'));
    const originalCwd = process.cwd();
    try {
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      const notes = join(tmp, 'tools', '_', 'notes.txt');
      mkdirSync(join(tmp, 'tools', '_'), { recursive: true });
      writeFileSync(notes, 'mine\n');
      process.chdir(tmp);

      const result = disable('tools');
      expect(result.isError).toBe(false);
      expect(result.message).not.toContain('removed');
      expect(readFileSync(notes, 'utf8')).toBe('mine\n');
      expect(isHooksUserDisabled()).toBe(true);
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('status does not report a preserved Husky dispatcher as installed', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-status-husky-'));
    const originalCwd = process.cwd();
    try {
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      mkdirSync(join(tmp, '.husky', '_'), { recursive: true });
      writeFileSync(join(tmp, '.husky', '_', 'h'), HUSKY_DISPATCHER);
      process.chdir(tmp);

      expect(disable('.husky').isError).toBe(false);
      expect(existsSync(join(tmp, '.husky', '_', 'h'))).toBe(true);
      expect(status().message).toContain('Dispatcher:     missing (.husky/_)');
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'disable leaves a foreign core.hooksPath alone but still records preference',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-foreign-disable-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        execSync('git config core.hooksPath .husky/_', { cwd: tmp });
        mkdirSync(join(tmp, '.husky', '_'), { recursive: true });
        writeFileSync(join(tmp, '.husky', 'pre-commit'), 'npm test\n');
        mkdirSync(join(tmp, '.vite-hooks', '_'), { recursive: true });
        writeFileSync(join(tmp, '.vite-hooks', '_', 'h'), hookScript('.vite-hooks'));
        process.chdir(tmp);

        const result = disable();
        expect(result.isError).toBe(false);
        expect(result.message).toContain('left unchanged');
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          '.husky/_',
        );
        expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
        expect(existsSync(join(tmp, '.husky', 'pre-commit'))).toBe(true);
        expect(isHooksUserDisabled()).toBe(true);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')('status reports preference and dispatcher state', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hooks-status-'));
    const originalCwd = process.cwd();
    try {
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      process.chdir(tmp);

      mkdirSync('.vite-hooks', { recursive: true });
      writeFileSync(join(tmp, '.vite-hooks', 'pre-commit'), 'vp staged\n');

      const trace = join(tmp, 'git.trace');
      vi.stubEnv('GIT_TRACE', trace);
      const unset = status();
      expect(unset.isError).toBe(false);
      expect(unset.message).toContain('Preference:     not set');
      const calls = readFileSync(trace, 'utf8').split('\n');
      for (const key of ['vp.hooks.dir', 'core.hooksPath']) {
        expect(calls.filter((line) => line.endsWith(` ${key}`))).toHaveLength(1);
      }

      expect(enable().isError).toBe(false);
      writeFileSync(trace, '');
      const active = status();
      const activeCalls = readFileSync(trace, 'utf8').split('\n');
      expect(activeCalls.filter((line) => line.endsWith(' vp.hooks.dir'))).toHaveLength(1);
      expect(active.isError).toBe(false);
      expect(active.status?.userDisabled).toBe(false);
      expect(active.status?.dispatcherInstalled).toBe(true);
      expect(active.status?.ownsHooksPath).toBe(true);
      expect(active.status?.projectHooks).toEqual(['pre-commit']);
      expect(active.message).toContain('Preference:     enabled');

      expect(disable().isError).toBe(false);
      const inactive = status();
      expect(inactive.status?.userDisabled).toBe(true);
      expect(inactive.status?.dispatcherInstalled).toBe(false);
      expect(inactive.message).toContain('Preference:     disabled (local)');
    } finally {
      vi.unstubAllEnvs();
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'remembers custom hooks dir across disable/enable/status without an explicit dir',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-stored-dir-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);

        const customDir = '.custom-hooks';
        mkdirSync(customDir, { recursive: true });
        writeFileSync(join(tmp, customDir, 'pre-commit'), 'vp staged\n');

        expect(enable(customDir).isError).toBe(false);
        expect(resolveHooksDir()).toBe(customDir);
        expect(existsSync(join(tmp, customDir, '_', 'pre-commit'))).toBe(true);
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          `${customDir}/_`,
        );

        // Callers that omit the dir (CLI without --hooks-dir) must hit the custom tree.
        const disabled = disable();
        expect(disabled.isError).toBe(false);
        expect(existsSync(join(tmp, customDir, '_'))).toBe(false);
        expect(existsSync(join(tmp, customDir, 'pre-commit'))).toBe(true);
        expect(existsSync(join(tmp, '.vite-hooks'))).toBe(false);
        expect(isHooksUserDisabled()).toBe(true);

        const inactive = status();
        expect(inactive.status?.hooksDir).toBe(customDir);
        expect(inactive.message).toContain('Preference:     disabled (local)');
        expect(inactive.message).toContain(`Hooks dir:      ${customDir}`);

        expect(enable().isError).toBe(false);
        expect(existsSync(join(tmp, customDir, '_', 'pre-commit'))).toBe(true);
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          `${customDir}/_`,
        );
        expect(isHooksUserDisabled()).toBe(false);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('rejects an absolute hooks directory for disable', () => {
    expect(disable(resolve(tmpdir(), 'external-hooks'))).toEqual({
      message: 'absolute hooks directory not allowed',
      isError: true,
    });
  });

  it.skipIf(process.platform === 'win32')(
    'treats an absolute core.hooksPath spelling as owned',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-abs-path-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);

        expect(enable().isError).toBe(false);
        const absoluteHooksPath = join(tmp, '.vite-hooks', '_');
        execSync(`git config core.hooksPath ${JSON.stringify(absoluteHooksPath)}`, { cwd: tmp });

        expect(status().status?.ownsHooksPath).toBe(true);
        expect(install()).toEqual({ message: '', isError: false });
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'disable unsets an absolute spelling of the owned hooks path',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-abs-path-disable-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);

        expect(enable().isError).toBe(false);
        const absoluteHooksPath = join(tmp, '.vite-hooks', '_');
        execSync(`git config core.hooksPath ${JSON.stringify(absoluteHooksPath)}`, { cwd: tmp });

        const result = disable();
        expect(result.isError).toBe(false);
        expect(result.message).toContain('unset core.hooksPath');
        expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
        expect(() => execSync('git config --get core.hooksPath', { cwd: tmp })).toThrow(
          /Command failed: git config/,
        );
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'disable and status from a nested cwd find a root dispatcher with no stored prefix',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-nested-unstored-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);

        // Pre-`vp hooks` clone: dispatcher + core.hooksPath, no vp.hooks.* keys.
        mkdirSync(join(tmp, '.vite-hooks', '_'), { recursive: true });
        writeFileSync(join(tmp, '.vite-hooks', '_', 'h'), hookScript('.vite-hooks'));
        writeFileSync(join(tmp, '.vite-hooks', '_', 'pre-commit'), '#!/usr/bin/env sh\n');
        execSync('git config core.hooksPath .vite-hooks/_', { cwd: tmp });

        mkdirSync(join(tmp, 'pkg'));
        process.chdir(join(tmp, 'pkg'));

        const before = status();
        expect(before.status?.ownsHooksPath).toBe(true);
        expect(before.status?.dispatcherInstalled).toBe(true);
        expect(before.status?.hooksDir).toBe('.vite-hooks');

        const result = disable();
        expect(result.isError).toBe(false);
        expect(result.message).toContain('unset core.hooksPath');
        expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
        expect(existsSync(join(tmp, 'pkg', '.vite-hooks'))).toBe(false);
        expect(() => execSync('git config --get core.hooksPath', { cwd: tmp })).toThrow(
          /Command failed: git config/,
        );
        expect(isHooksUserDisabled()).toBe(true);
        expect(
          execSync('git config --local --get vp.hooks.prefix', { cwd: tmp }).toString().trim(),
        ).toBe('.');

        process.chdir(tmp);
        expect(enable().isError).toBe(false);
        expect(existsSync(join(tmp, '.vite-hooks', '_', 'pre-commit'))).toBe(true);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'disable from a nested cwd tears down the remembered root dispatcher',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-nested-cwd-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        process.chdir(tmp);
        expect(enable().isError).toBe(false);
        expect(existsSync(join(tmp, '.vite-hooks', '_', 'pre-commit'))).toBe(true);

        mkdirSync(join(tmp, 'pkg'));
        process.chdir(join(tmp, 'pkg'));

        const result = disable();
        expect(result.isError).toBe(false);
        expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
        expect(existsSync(join(tmp, 'pkg', '.vite-hooks'))).toBe(false);
        expect(() => execSync('git config --get core.hooksPath', { cwd: tmp })).toThrow(
          /Command failed: git config/,
        );
        expect(isHooksUserDisabled()).toBe(true);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'remembers a subdirectory install when later commands run from the repo root',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-subdir-install-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        mkdirSync(join(tmp, 'pkg'));
        process.chdir(join(tmp, 'pkg'));

        expect(enable().isError).toBe(false);
        expect(existsSync(join(tmp, 'pkg', '.vite-hooks', '_', 'pre-commit'))).toBe(true);
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          'pkg/.vite-hooks/_',
        );

        process.chdir(tmp);
        const result = disable();
        expect(result.isError).toBe(false);
        expect(existsSync(join(tmp, 'pkg', '.vite-hooks', '_'))).toBe(false);
        expect(() => execSync('git config --get core.hooksPath', { cwd: tmp })).toThrow(
          /Command failed: git config/,
        );
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'disable unsets a local Vite+ path hidden by a foreign worktree path',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-worktree-hidden-local-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        execSync('git config extensions.worktreeConfig true', { cwd: tmp });
        execSync('git config --local core.hooksPath .vite-hooks/_', { cwd: tmp });
        execSync('git config --worktree core.hooksPath .husky/_', { cwd: tmp });
        mkdirSync(join(tmp, '.vite-hooks', '_'), { recursive: true });
        writeFileSync(join(tmp, '.vite-hooks', '_', 'h'), hookScript('.vite-hooks'));
        process.chdir(tmp);

        const result = disable();
        expect(result.isError).toBe(false);
        expect(isHooksUserDisabled()).toBe(true);
        expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
        expect(() => execSync('git config --local --get core.hooksPath', { cwd: tmp })).toThrow(
          /Command failed: git config/,
        );
        expect(
          execSync('git config --worktree --get core.hooksPath', { cwd: tmp }).toString().trim(),
        ).toBe('.husky/_');
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          '.husky/_',
        );
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'disable unsets only the worktree Vite+ path and leaves a foreign local path',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-worktree-disable-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        execSync('git config extensions.worktreeConfig true', { cwd: tmp });
        execSync('git config --local core.hooksPath .husky/_', { cwd: tmp });
        execSync('git config --worktree core.hooksPath .vite-hooks/_', { cwd: tmp });
        mkdirSync(join(tmp, '.vite-hooks', '_'), { recursive: true });
        writeFileSync(join(tmp, '.vite-hooks', '_', 'h'), hookScript('.vite-hooks'));
        process.chdir(tmp);

        const result = disable();
        expect(result.isError).toBe(false);
        expect(isHooksUserDisabled()).toBe(true);
        expect(existsSync(join(tmp, '.vite-hooks', '_'))).toBe(false);
        // Local foreign value must remain; effective path should fall back to it.
        expect(
          execSync('git config --local --get core.hooksPath', { cwd: tmp }).toString().trim(),
        ).toBe('.husky/_');
        expect(() => execSync('git config --worktree --get core.hooksPath', { cwd: tmp })).toThrow(
          /Command failed: git config/,
        );
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          '.husky/_',
        );
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'disable refuses an unsafe dispatcher tree before mutating hooksPath or preference',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-unsafe-disable-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        const externalFile = join(tmp, 'external-hook-runner');
        mkdirSync(join(tmp, '.vite-hooks', '_'), { recursive: true });
        writeFileSync(externalFile, 'keep me\n');
        symlinkSync(externalFile, join(tmp, '.vite-hooks', '_', 'h'));
        execSync('git config core.hooksPath .vite-hooks/_', { cwd: tmp });
        process.chdir(tmp);

        expect(disable()).toEqual({
          message: 'symbolic hook path ".vite-hooks/_/h" not allowed',
          isError: false,
        });
        expect(isHooksUserDisabled()).toBe(false);
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          '.vite-hooks/_',
        );
        expect(existsSync(join(tmp, '.vite-hooks', '_', 'h'))).toBe(true);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not adopt Husky v9 .husky/_/h as a Vite+ dispatcher in status or disable',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-husky-v9-not-adopted-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        execSync('git config core.hooksPath .husky/_', { cwd: tmp });
        mkdirSync(join(tmp, '.husky', '_'), { recursive: true });
        writeFileSync(join(tmp, '.husky', '_', 'h'), HUSKY_DISPATCHER);
        writeFileSync(join(tmp, '.husky', 'pre-commit'), 'npm test\n');
        process.chdir(tmp);

        const current = status();
        expect(current.isError).toBe(false);
        expect(current.status?.hooksDir).toBe('.vite-hooks');
        expect(current.status?.ownsHooksPath).toBe(false);
        expect(current.message).toContain('Hooks dir:      .vite-hooks');
        expect(current.message).toContain('core.hooksPath: .husky/_ (not Vite+ dispatcher)');
        expect(current.message).not.toContain('(Vite+ dispatcher)');

        const disabled = disable();
        expect(disabled.isError).toBe(false);
        expect(disabled.message).toContain('left unchanged');
        expect(execSync('git config --get core.hooksPath', { cwd: tmp }).toString().trim()).toBe(
          '.husky/_',
        );
        expect(existsSync(join(tmp, '.husky', '_'))).toBe(true);
        expect(readFileSync(join(tmp, '.husky', '_', 'h'), 'utf8')).toBe(HUSKY_DISPATCHER);
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'adopts a pre-vp-hooks Vite+ custom dispatcher when h has Vite+ markers',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-custom-vite-dispatcher-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        execSync('git config core.hooksPath .custom-hooks/_', { cwd: tmp });
        mkdirSync(join(tmp, '.custom-hooks', '_'), { recursive: true });
        writeFileSync(join(tmp, '.custom-hooks', '_', 'h'), hookScript('.custom-hooks'));
        process.chdir(tmp);

        const current = status();
        expect(current.isError).toBe(false);
        expect(current.status?.hooksDir).toBe('.custom-hooks');
        expect(current.status?.ownsHooksPath).toBe(true);
        expect(current.message).toContain('core.hooksPath: .custom-hooks/_ (Vite+ dispatcher)');
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'handles a non-directory core.hooksPath (/dev/null) in status and disable',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-dev-null-'));
      const originalCwd = process.cwd();
      try {
        execSync('git init', { cwd: tmp, stdio: 'ignore' });
        execSync('git config --local core.hooksPath /dev/null', { cwd: tmp });
        process.chdir(tmp);

        const current = status();
        expect(current.isError).toBe(false);
        expect(current.status?.hooksDir).toBe('.vite-hooks');
        expect(current.status?.ownsHooksPath).toBe(false);
        expect(current.message).toContain('Hooks dir:      .vite-hooks');
        expect(current.message).toContain('(not Vite+ dispatcher)');

        const disabled = disable();
        expect(disabled.isError).toBe(false);
        expect(disabled.message).toContain('left unchanged');
        expect(
          execSync('git config --local --get core.hooksPath', { cwd: tmp }).toString().trim(),
        ).toBe('/dev/null');
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});

describe('git binary that does not start', () => {
  it('marks a missing git binary so a caller can tell it from other errors', () => {
    const missing = { message: 'git command not found', isError: true, reason: 'git-not-found' };
    withoutGit(() => {
      expect(resolveHooksLocation()).toEqual(missing);
      expect(install()).toEqual(missing);
    });
  });

  it.each([
    ['enable', enable],
    ['disable', disable],
    ['status', status],
  ] as const)('keeps a missing git binary an error for vp hooks %s', (_name, command) => {
    withoutGit(() => {
      expect(command()).toMatchObject({ message: 'git command not found', isError: true });
    });
  });

  it.skipIf(process.platform === 'win32')(
    'does not report a missing binary when a signal stops git',
    () => {
      const result = withOnlyPath(
        (bin) => writeFileSync(join(bin, 'git'), '#!/bin/sh\nkill -KILL $$\n', { mode: 0o755 }),
        () => resolveHooksLocation(),
      );
      expect(result).toEqual({ message: 'failed to run git rev-parse (SIGKILL)', isError: true });
      expect(result).not.toHaveProperty('reason');
    },
  );
});

describe('hookScript env gates', () => {
  it('honors VP_GIT_HOOKS and keeps VITE_GIT_HOOKS as a deprecated alias', () => {
    const script = hookScript('.vite-hooks');
    expect(script).toContain('"$VP_GIT_HOOKS" = "2"');
    expect(script).toContain('"$VITE_GIT_HOOKS" = "2"');
    expect(script).toContain('"${VP_GIT_HOOKS-}" = "0"');
    expect(script).toContain('"${VITE_GIT_HOOKS-}" = "0"');
  });
});

describe('hookScript', () => {
  it('should handle ./ prefix correctly (bug case)', () => {
    // "./.config/husky" should produce same depth as ".config/husky"
    // Before fix: filter(Boolean) kept "." → 3 segments → depth 5 (wrong)
    // After fix: filter out "." → 2 segments → depth 4 (correct)
    const withDot = hookScript('./.config/husky');
    const withoutDot = hookScript('.config/husky');
    expect(countDirnameCalls(withDot)).toBe(countDirnameCalls(withoutDot));
    expect(countDirnameCalls(withDot)).toBe(4);
  });

  it('should handle ./ prefix for simple dir', () => {
    // "./custom-hooks" should produce same depth as "custom-hooks"
    const withDot = hookScript('./custom-hooks');
    const withoutDot = hookScript('custom-hooks');
    expect(countDirnameCalls(withDot)).toBe(countDirnameCalls(withoutDot));
    expect(countDirnameCalls(withDot)).toBe(3);
  });

  it.skipIf(process.platform !== 'win32')('should handle Windows separators in nested dirs', () => {
    const withWindowsSeparators = hookScript(String.raw`.config\husky`);
    const withPosixSeparators = hookScript('.config/husky');
    expect(countDirnameCalls(withWindowsSeparators)).toBe(countDirnameCalls(withPosixSeparators));
    expect(countDirnameCalls(withWindowsSeparators)).toBe(4);
  });

  it.skipIf(process.platform !== 'win32')(
    'puts the project bin directory first for absolute hook paths',
    () => {
      const tmp = mkdtempSync(join(tmpdir(), 'absolute hooks-'));
      try {
        execFileSync('git', ['init', '--quiet'], { cwd: tmp });
        const dir = join(tmp, '.vite-hooks');
        const dispatcher = join(dir, '_');
        mkdirSync(dispatcher, { recursive: true });
        mkdirSync(join(tmp, 'node_modules', '.bin'), { recursive: true });
        writeFileSync(join(dispatcher, 'h'), hookScript('.vite-hooks'));
        writeFileSync(join(dispatcher, 'pre-commit'), HOOK_STUB_SCRIPT);
        writeFileSync(
          join(dir, 'pre-commit'),
          'test "${PATH%%:*}" -ef node_modules/.bin && echo project-bin\n',
        );

        for (const hooksPath of [dispatcher, dispatcher.replaceAll('\\', '/')]) {
          const result = spawnSync(
            'git',
            ['-c', `core.hooksPath=${hooksPath}`, 'hook', 'run', 'pre-commit'],
            {
              cwd: tmp,
              encoding: 'utf8',
              env: {
                ...process.env,
                XDG_CONFIG_HOME: join(tmp, '.config'),
                HUSKY: undefined,
                VP_GIT_HOOKS: undefined,
                VITE_GIT_HOOKS: undefined,
              },
            },
          );
          expect(result.status).toBe(0);
          expect(result.stderr).toContain('project-bin');
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')('treats a backslash as a literal POSIX filename', () => {
    expect(countDirnameCalls(hookScript(String.raw`.config\husky`))).toBe(3);
  });

  it.skipIf(process.platform === 'win32').each([undefined, 'vp-home'])(
    'preserves inherited PATH with project binaries first when VP_HOME is %s',
    (vpHome) => {
      const tmp = mkdtempSync(join(tmpdir(), 'hooks-path-test-'));
      try {
        const hooksDir = join(tmp, '.vite-hooks');
        const internalHooksDir = join(hooksDir, '_');
        const nodeModulesBin = join(tmp, 'node_modules', '.bin');
        const home = join(tmp, 'home');
        const inheritedPath = '/usr/bin:/bin';

        mkdirSync(internalHooksDir, { recursive: true });
        mkdirSync(nodeModulesBin, { recursive: true });
        // Both legacy directories exist so either fallback would change the hook's PATH.
        mkdirSync(join(tmp, 'vp-home', 'bin'), { recursive: true });
        mkdirSync(join(home, '.vite-plus', 'bin'), { recursive: true });

        writeFileSync(join(internalHooksDir, 'h'), hookScript('.vite-hooks'), { mode: 0o755 });
        writeFileSync(
          join(internalHooksDir, 'pre-commit'),
          '#!/usr/bin/env sh\n. "$(dirname "$0")/h"',
          { mode: 0o755 },
        );
        writeFileSync(join(hooksDir, 'pre-commit'), 'hook-command\n');
        writeFileSync(join(nodeModulesBin, 'hook-command'), '#!/bin/sh\nprintf "%s" "$PATH"\n', {
          mode: 0o755,
        });

        const output = execSync('sh .vite-hooks/_/pre-commit', {
          cwd: tmp,
          env: {
            HOME: home,
            PATH: inheritedPath,
            VP_HOME: vpHome && join(tmp, vpHome),
          },
          encoding: 'utf8',
        });

        expect(output).toBe(`./node_modules/.bin:${inheritedPath}`);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'runs package binaries from the active worktree after cd',
    () => {
      const packagePath = 'packages/my pkg';
      const hooksDir = '.config/hooks';
      // These checkouts need a colon-free PATH entry even when TMPDIR contains a colon.
      const systemTemp = realpathSync(tmpdir());
      const tempRoot = systemTemp.includes(':') ? realpathSync('/tmp') : systemTemp;
      expect(tempRoot).not.toContain(':');
      const tmp = mkdtempSync(join(tempRoot, 'hooks-worktree-path-'));
      const linked = join(tmp, 'linked');
      const checkouts = [tmp, linked];
      const originalCwd = process.cwd();
      try {
        execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
        const commit = runCommit(tmp, 'initial', '-c', 'core.hooksPath=/dev/null');
        expect(commit.status, commit.stderr).toBe(0);
        execFileSync('git', ['worktree', 'add', '--detach', linked], { cwd: tmp, stdio: 'ignore' });

        for (const root of checkouts) {
          const pkgDir = join(root, packagePath);
          const binDir = join(pkgDir, 'node_modules', '.bin');
          mkdirSync(binDir, { recursive: true });
          process.chdir(pkgDir);
          expect(install(hooksDir).isError).toBe(false);
          expect(
            execFileSync('git', ['config', '--get', 'core.hooksPath'], { encoding: 'utf8' }).trim(),
          ).toBe(`${packagePath}/${hooksDir}/_`);
          writeFileSync(
            join(pkgDir, hooksDir, 'pre-commit'),
            `cd './${packagePath}'\nhook-command\n`,
          );
          writeFileSync(join(binDir, 'hook-command'), '#!/bin/sh\nprintf "%s" "$0"\n', {
            mode: 0o755,
          });
          // A competing package on CDPATH must not affect project command lookup.
          mkdirSync(join(root, 'shadow', packagePath), { recursive: true });
        }

        // Run both after the last install, since linked worktrees share core.hooksPath.
        for (const root of checkouts) {
          const result = spawnSync('git', ['hook', 'run', 'pre-commit'], {
            cwd: root,
            env: { HOME: join(tmp, 'home'), PATH: '/usr/bin:/bin', CDPATH: join(root, 'shadow') },
            encoding: 'utf8',
          });
          expect(result.status, result.stderr).toBe(0);
          // Git forwards hook stdout to stderr.
          expect(result.stderr).toBe(
            join(root, packagePath, 'node_modules', '.bin', 'hook-command'),
          );
        }
      } finally {
        process.chdir(originalCwd);
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});
