import { stripVTControlCharacters } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getNextCommand, showCreateSummary } from '../summary.ts';

// `terminal.ts` loads the NAPI binding for the Vite+ header, so the tests replace the module.
const terminal = vi.hoisted(() => ({
  log: vi.fn<(message: string) => void>(),
  accent: (text: string) => text,
  formatDuration: (durationMs: number) => `${durationMs}ms`,
}));

vi.mock('../../utils/terminal.ts', () => terminal);

const installed = { durationMs: 1200, exitCode: 0, status: 'installed' } as const;
const formatted = { durationMs: 30, exitCode: 0, status: 'formatted' } as const;
const failed = { durationMs: 30, exitCode: 1, status: 'failed' } as const;
const skipped = { durationMs: 0, status: 'skipped' } as const;
const allStepsPassed = { installSummary: installed, fmtSummary: formatted };

const baseOptions = {
  description: 'Vite application',
  gitInitialized: false,
  packageManager: 'pnpm',
  packageManagerVersion: '11.21.0',
  projectDir: 'create-failure-demo',
  runCommand: 'vp run',
  installCommand: 'vp install',
  formatCommand: 'vp fmt',
};

// `vp create vite:generator` in a monorepo: the install and the format step run from the workspace root.
const workspaceOptions = {
  ...baseOptions,
  projectDir: 'tools/my-generator',
  formatPaths: ['tools/my-generator', 'vite.config.ts'],
};

function output() {
  return stripVTControlCharacters(terminal.log.mock.calls.map((call) => call[0]).join('\n'));
}

describe('getNextCommand', () => {
  it('prefixes a cd when the project is in a subdirectory', () => {
    expect(getNextCommand('demo', 'vp run')).toBe('cd demo && vp run');
  });

  it('omits the cd for the current directory', () => {
    expect(getNextCommand('.', 'vp run')).toBe('vp run');
    expect(getNextCommand('', 'vp run')).toBe('vp run');
  });

  it('quotes directories the shell would split or read as an option', () => {
    expect(getNextCommand('examples with spaces/my-app', 'vp run')).toBe(
      'cd "examples with spaces/my-app" && vp run',
    );
    expect(getNextCommand('-app', 'vp run')).toBe('cd ./-app && vp run');
  });
});

describe('showCreateSummary', () => {
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    terminal.log.mockClear();
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = previousExitCode;
  });

  it('suggests the run command and keeps the exit code after a successful install', () => {
    showCreateSummary({ ...baseOptions, ...allStepsPassed });

    const text = output();
    expect(text).toContain('Scaffolded');
    expect(text).toContain('Dependencies installed');
    expect(text).toContain('Next: cd create-failure-demo && vp run');
    expect(text).not.toContain('not installed');
    expect(text).not.toContain('not formatted');
    expect(process.exitCode).toBeUndefined();
  });

  it('shows the Node.js version that the project selects', () => {
    showCreateSummary({ ...baseOptions, ...allStepsPassed, node: { version: '90.1.0' } });

    const text = output();
    expect(text).toContain('Node 90.1.0  pnpm 11.21.0');
    expect(text).toContain('Next: cd create-failure-demo && vp run');
  });

  // `.node-version` leaves the pnpm lockfile as it is, so the pin needs no install after it.
  it.each([
    ['vp run', allStepsPassed],
    ['vp install && vp fmt', { installSummary: failed }],
  ])('suggests a Node.js pin before %s in a project without a version', (command, summary) => {
    const node = { version: '90.1.0', undeclared: true };
    showCreateSummary({ ...baseOptions, ...summary, node });

    const text = output();
    expect(text).toContain('Node 90.1.0  pnpm 11.21.0');
    expect(text).toContain(
      `! The project declares no Node.js version, so Vite+ would run it on ${process.versions.node}`,
    );
    expect(text).toContain(
      `Next: cd create-failure-demo && vp env pin 90.1.0 --target node-version && ${command}`,
    );
  });

  // Issue #2453: after a failed install the summary showed "Next: vp run" and the exit code was 0.
  it('suggests the recovery command and sets exit code 1 after a failed install', () => {
    showCreateSummary({ ...baseOptions, installSummary: failed });

    const text = output();
    expect(text).toContain('✗ Dependencies were not installed (exit code 1)');
    expect(text).toContain('Next: cd create-failure-demo && vp install && vp fmt');
    expect(text).not.toContain('vp run');
    expect(process.exitCode).toBe(1);
  });

  // A package manager that a signal stops prints no error. Its exit code is the only information.
  it('shows the exit code of the package manager after a failed install', () => {
    showCreateSummary({ ...baseOptions, installSummary: { ...failed, exitCode: 139 } });

    expect(output()).toContain('✗ Dependencies were not installed (exit code 139)');
    expect(process.exitCode).toBe(1);
  });

  it('repeats a workspace install from the workspace root with the same format targets', () => {
    showCreateSummary({ ...workspaceOptions, installSummary: failed, installDir: '' });

    expect(output()).toContain('Next: vp install && vp fmt tools/my-generator vite.config.ts');
  });

  it('changes to the workspace root when the current directory is below it', () => {
    showCreateSummary({ ...workspaceOptions, installSummary: failed, installDir: '../..' });

    expect(output()).toContain(
      'Next: cd ../.. && vp install && vp fmt tools/my-generator vite.config.ts',
    );
  });

  it('quotes a format target that the shell would split', () => {
    showCreateSummary({
      ...baseOptions,
      projectDir: 'examples with spaces/my-app',
      installSummary: failed,
      installDir: '',
      formatPaths: ['examples with spaces/my-app'],
    });

    expect(output()).toContain('Next: vp install && vp fmt "examples with spaces/my-app"');
  });

  // `vp create --keep-existing` formats only the files that the scaffold added.
  it('repeats the format step only for the files that a scaffold around existing files added', () => {
    showCreateSummary({
      ...baseOptions,
      installSummary: failed,
      formatPaths: ['index.html', 'package.json', 'src'],
    });

    expect(output()).toContain(
      'Next: cd create-failure-demo && vp install && vp fmt index.html package.json src',
    );
  });

  it('suggests only the install command when the scaffold added no file', () => {
    showCreateSummary({ ...baseOptions, installSummary: failed, formatPaths: [] });

    const text = output();
    expect(text).toContain('Next: cd create-failure-demo && vp install');
    expect(text).not.toContain('vp fmt');
  });

  it('suggests the run command in the project directory after a workspace install', () => {
    showCreateSummary({ ...workspaceOptions, ...allStepsPassed, installDir: '' });

    expect(output()).toContain('Next: cd tools/my-generator && vp run');
  });

  it.each([
    ['after a successful install', installed],
    ['when the install did not run', skipped],
  ])('warns about a format failure %s and still suggests the run command', (_, installSummary) => {
    showCreateSummary({ ...baseOptions, installSummary, fmtSummary: failed });

    const text = output();
    expect(text).toContain('! Code was not formatted');
    expect(text).toContain('Next: cd create-failure-demo && vp run');
    expect(text).not.toContain('not installed');
    expect(process.exitCode).toBeUndefined();
  });

  it('suggests an initial commit only when a repository was initialized', () => {
    showCreateSummary({ ...baseOptions, ...allStepsPassed });
    expect(output()).not.toContain('Git (optional)');

    terminal.log.mockClear();
    showCreateSummary({ ...baseOptions, ...allStepsPassed, gitInitialized: true });
    expect(output()).toContain(
      'Git (optional): git -C create-failure-demo add -A && git -C create-failure-demo commit -m "chore: initial commit"',
    );
  });

  it('keeps a non-zero exit code that an earlier step set', () => {
    process.exitCode = 1;
    showCreateSummary({ ...baseOptions, ...allStepsPassed });

    expect(process.exitCode).toBe(1);
  });
});
