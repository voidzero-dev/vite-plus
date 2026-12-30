import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock(import('../../utils/approve-builds.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  detectGatedBuilds: vi.fn<typeof detectGatedBuilds>(),
}));

import type { PackageManager } from '../../types/index.ts';
import { detectGatedBuilds } from '../../utils/approve-builds.ts';
import {
  formatPendingBuildsWarning,
  handleInstallResult,
  reconcilePendingBuilds,
} from '../install-result.ts';
import { createMigrationReport } from '../report.ts';

const here = import.meta.dirname;
const binPath = path.resolve(here, '..', 'bin.ts');

/**
 * `runViteInstall` returns `{ status: 'failed', exitCode }` (it does not throw)
 * when the install process exits non-zero. Earlier versions of `migration/bin.ts`
 * only summed `installSummary.durationMs` and reported success regardless of
 * `status`, which left the project's `node_modules` desynced from a freshly
 * mutated `package.json` while still printing "Dependencies installed".
 */
const spyConsole = () => vi.spyOn(console, 'error').mockImplementation(() => {});

describe('handleInstallResult', () => {
  const rootDir = '/project';
  const failureMessage = (exitCode: number) =>
    `Dependency installation failed (exit code ${exitCode}). Run \`vp install\` manually in ${rootDir} to resync node_modules.`;
  let originalExitCode: typeof process.exitCode;
  let consoleError: ReturnType<typeof spyConsole>;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    consoleError = spyConsole();
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    consoleError.mockRestore();
  });

  it('credits the install duration on success', () => {
    const report = createMigrationReport();

    expect(
      handleInstallResult({ status: 'installed', durationMs: 1234, exitCode: 0 }, rootDir, report),
    ).toBe(1234);
    expect(report.warnings).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each([
    [7, 7],
    [undefined, 1],
  ])('warns and sets exitCode when the install fails with exit code %s', (exitCode, expected) => {
    const report = createMigrationReport();

    expect(
      handleInstallResult({ status: 'failed', durationMs: 1234, exitCode }, rootDir, report),
    ).toBe(0);
    expect(report.warnings).toEqual([failureMessage(expected)]);
    expect(process.exitCode).toBe(expected);
    expect(consoleError).toHaveBeenCalledWith(expect.any(String), failureMessage(expected));
  });

  it('warns without setting exitCode for a best-effort install that fails', () => {
    const report = createMigrationReport();

    expect(
      handleInstallResult({ status: 'failed', durationMs: 1234, exitCode: 7 }, rootDir, report, {
        propagateExitCode: false,
      }),
    ).toBe(0);
    expect(report.warnings).toEqual([failureMessage(7)]);
    expect(process.exitCode).toBeUndefined();
    expect(consoleError).toHaveBeenCalledWith(expect.any(String), failureMessage(7));
  });

  it('tells the user what to do before the next install when a release-age policy blocks it', () => {
    const report = createMigrationReport();

    handleInstallResult(
      {
        status: 'failed',
        durationMs: 1234,
        exitCode: 1,
        releaseAgeBlock: 'Your release-age policy blocks yuku@0.30.2. Wait.',
      },
      rootDir,
      report,
    );
    expect(report.warnings).toEqual([
      `Dependency installation failed (exit code 1). Your release-age policy blocks yuku@0.30.2. Wait. Then run \`vp install\` in ${rootDir}.`,
    ]);
    expect(process.exitCode).toBe(1);
  });

  it("adds what to do about pnpm's trust policy to the usual advice", () => {
    const report = createMigrationReport();
    const trustPolicyFix =
      "If pnpm's `trustPolicy` blocks a release named in pnpm's output, allow it.";

    handleInstallResult(
      { status: 'failed', durationMs: 1234, exitCode: 1, trustPolicyFix },
      rootDir,
      report,
    );
    expect(report.warnings).toEqual([`${failureMessage(1)} ${trustPolicyFix}`]);
    expect(process.exitCode).toBe(1);
  });

  it('records each pending build once across installs', () => {
    const report = createMigrationReport();

    handleInstallResult(
      { status: 'installed', durationMs: 1, pendingBuilds: ['esbuild', 'sharp'] },
      rootDir,
      report,
      { propagateExitCode: false },
    );
    handleInstallResult(
      { status: 'installed', durationMs: 1, pendingBuilds: ['sharp', 'better-sqlite3'] },
      rootDir,
      report,
    );
    expect(report.pendingBuilds).toEqual(['esbuild', 'sharp', 'better-sqlite3']);
    expect(report.warnings).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it.each(['skipped', 'formatted'] as const)('stays silent for a %s install', (status) => {
    const report = createMigrationReport();

    expect(handleInstallResult({ status, durationMs: 1234 }, rootDir, report)).toBe(0);
    expect(report.warnings).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('reconcilePendingBuilds', () => {
  const esbuildLock = "lockfileVersion: '9.0'\npackages:\n  esbuild@0.28.2: {}\n";
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-pending-builds-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }

  /** Reconcile earlier reports after a final install that reported `finalBuilds`. */
  async function reconcile(
    packageManager: PackageManager,
    earlierBuilds: Array<string>,
    finalBuilds?: Array<string>,
  ) {
    const report = createMigrationReport();
    report.pendingBuilds = earlierBuilds;
    await reconcilePendingBuilds(
      { status: 'installed', durationMs: 1, pendingBuilds: finalBuilds },
      report,
      packageManager,
      root,
    );
    return report.pendingBuilds;
  }

  it('drops npm packages that the final lockfile no longer has', async () => {
    write(
      'package-lock.json',
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/needs-approval': {},
          'node_modules/vite-node/node_modules/@esbuild/darwin-arm64': {},
          'packages/app': {},
          'packages/app/node_modules/sharp': {},
        },
      }),
    );

    expect(
      await reconcile('npm', ['esbuild', 'needs-approval', '@esbuild/darwin-arm64', 'sharp']),
    ).toEqual(['needs-approval', '@esbuild/darwin-arm64', 'sharp']);
  });

  it('reads every pnpm lockfile document and drops approved builds', async () => {
    // pnpm keeps a removed package in its virtual store for days.
    fs.mkdirSync(path.join(root, 'node_modules/.pnpm/esbuild@0.25.0'), { recursive: true });
    write(
      'pnpm-lock.yaml',
      [
        '---',
        "lockfileVersion: '9.0'",
        'packages:',
        "  '@pnpm/exe@12.0.0': {}",
        '---',
        "lockfileVersion: '9.0'",
        'packages:',
        "  '@esbuild/darwin-arm64@0.25.0': {}",
        '  edgedriver@6.1.0: {}',
        '  gated-build@file:artifacts/gated-build-1.0.0.tgz: {}',
        '  sharp@0.34.0: {}',
        '',
      ].join('\n'),
    );
    write(
      'pnpm-workspace.yaml',
      'allowBuilds:\n  edgedriver: true\n  sharp: set this to true or false\n',
    );

    expect(
      await reconcile('pnpm', [
        'esbuild',
        '@esbuild/darwin-arm64',
        'edgedriver',
        'gated-build',
        'sharp',
      ]),
    ).toEqual(['@esbuild/darwin-arm64', 'gated-build', 'sharp']);
  });

  it('keeps an npm build installed under an alias', async () => {
    write(
      'package-lock.json',
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/legacy-polyfills': { name: 'core-js', version: '3.39.0' },
        },
      }),
    );

    const pendingBuilds = await reconcile('npm', ['core-js']);
    expect(pendingBuilds).toEqual(['core-js']);
    // npm approves the real package name; the alias returns ENOMATCH.
    expect(formatPendingBuildsWarning(pendingBuilds, 'npm')).toContain(
      '`vp pm approve-builds core-js`',
    );
  });

  it.each([
    ['older versions only', 'esbuild@0.27.7: true\n  esbuild@0.28.1: true', ['esbuild']],
    ['the locked version', 'esbuild@0.28.2: true', []],
    ['a version list with the locked version', "'esbuild@0.27.7 || 0.28.2': true", []],
    ['every version', 'esbuild: true', []],
  ])('matches a pnpm approval for %s', async (_, approvals, expected) => {
    write('pnpm-lock.yaml', esbuildLock);
    write('pnpm-workspace.yaml', `allowBuilds:\n  ${approvals}\n`);

    expect(await reconcile('pnpm', ['esbuild'])).toEqual(expected);
  });

  it('matches versions in pnpm 10 onlyBuiltDependencies', async () => {
    write('pnpm-lock.yaml', esbuildLock);
    write(
      'package.json',
      JSON.stringify({ pnpm: { onlyBuiltDependencies: ['esbuild@0.27.7 || 0.28.1'] } }),
    );

    expect(await reconcile('pnpm', ['esbuild'])).toEqual(['esbuild']);
  });

  it('keeps every build that the final install reports', async () => {
    // The approval names another version, so pnpm still blocks this one.
    write('pnpm-lock.yaml', esbuildLock);
    write('pnpm-workspace.yaml', 'allowBuilds:\n  esbuild@0.28.1: true\n');

    expect(await reconcile('pnpm', ['esbuild', 'removed'], ['esbuild'])).toEqual(['esbuild']);
  });

  it('reads no lockfile when the final install reported every build', async () => {
    write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n");
    const readFileSync = vi.spyOn(fs, 'readFileSync');
    try {
      for (const pendingBuilds of [[], ['esbuild']]) {
        await reconcile('pnpm', pendingBuilds, pendingBuilds);
      }
      expect(readFileSync).not.toHaveBeenCalled();
    } finally {
      readFileSync.mockRestore();
    }
  });

  it('keeps Yarn reports from the first install while the lockfile resolves them', async () => {
    write(
      'yarn.lock',
      [
        '__metadata:',
        '  version: 8',
        '',
        '"esbuild@npm:^0.25.0":',
        '  version: 0.25.12',
        '  resolution: "esbuild@npm:0.25.12"',
        '',
      ].join('\n'),
    );

    expect(await reconcile('yarn', ['esbuild', 'sharp'])).toEqual(['esbuild']);
  });

  it('keeps every report without a readable lockfile', async () => {
    expect(await reconcile('pnpm', ['esbuild'])).toEqual(['esbuild']);
  });

  it('asks Bun for the packages it still blocks', async () => {
    vi.mocked(detectGatedBuilds).mockResolvedValue(['needs-approval']);

    expect(await reconcile('bun', [])).toEqual(['needs-approval']);
    expect(detectGatedBuilds).toHaveBeenCalledWith(root, 'bun', undefined);
  });

  it('reports nothing after a failed install', async () => {
    const report = createMigrationReport();
    report.pendingBuilds = ['esbuild'];

    await reconcilePendingBuilds({ status: 'failed', durationMs: 1 }, report, 'npm', root);
    expect(report.pendingBuilds).toEqual([]);
  });
});

describe('formatPendingBuildsWarning', () => {
  it('returns nothing without pending builds', () => {
    expect(formatPendingBuildsWarning([], 'pnpm')).toBeUndefined();
  });

  it('points pnpm users to the approve-builds picker', () => {
    expect(formatPendingBuildsWarning(['esbuild', 'sharp'], 'pnpm')).toBe(
      'pnpm skipped build scripts for esbuild, sharp. Run `vp pm approve-builds` to approve or deny them.',
    );
  });

  it.each(['npm', 'bun'])('names the packages for %s', (packageManager) => {
    expect(formatPendingBuildsWarning(['esbuild', 'sharp'], packageManager)).toBe(
      `${packageManager} skipped build scripts for esbuild, sharp. Run \`vp pm approve-builds esbuild sharp\` to approve them.`,
    );
  });

  it('points yarn users to dependenciesMeta', () => {
    expect(formatPendingBuildsWarning(['esbuild'], 'yarn')).toBe(
      'yarn skipped build scripts for esbuild. To run them, set `dependenciesMeta.<package>.built: true` in the root package.json and run `vp install`.',
    );
  });
});

// `bin.ts` runs `main()` on import, so its install sites cannot be exercised
// from a unit test. These source guards keep them routed through the helper.
describe('migration bin install sites', () => {
  const binSource = fs.readFileSync(binPath, 'utf8');
  const installs = Array.from(
    binSource.matchAll(/const (\w+) = await runMigrationInstall\(/g),
    (match) => match[1],
  );

  it('routes every install result through `handleInstallResult`', () => {
    // Only `runMigrationInstall` calls `runViteInstall`, so every install
    // keeps lifecycle scripts from setting up hooks and agent files.
    expect(binSource.match(/runViteInstall\(/g)).toHaveLength(1);
    // Every call is captured, so an install whose result is ignored fails here.
    expect(installs).toHaveLength(binSource.match(/await runMigrationInstall\(/g)?.length ?? 0);
    expect(installs.length).toBeGreaterThan(0);
    for (const name of installs) {
      expect(binSource).toMatch(new RegExp(`handleInstallResult\\(\\s*${name},`));
      // Reading the duration directly would credit failed installs.
      expect(binSource).not.toContain(`${name}.durationMs`);
    }
  });

  it('reconciles pending builds after every final install', () => {
    // Earlier installs can report builds that the migration later removed.
    const finalInstalls = installs.filter((name) => name !== 'initialInstallSummary');
    expect(finalInstalls).toHaveLength(installs.length - 1);
    for (const name of finalInstalls) {
      expect(binSource).toMatch(new RegExp(`reconcilePendingBuilds\\(\\s*${name},`));
    }
  });

  it('defers Vitest compatibility writes until all tool migration abort gates pass', () => {
    const full = binSource.slice(
      binSource.indexOf('async function executeMigrationPlan('),
      binSource.indexOf('async function main('),
    );
    const existing = binSource.slice(binSource.indexOf('async function main('));
    for (const branch of [full, existing]) {
      expect(branch).not.toContain('applyVitestV5Migration(vitestV5Plan)');
      const apply = branch.indexOf('vitestV5Plan = applyRefreshedVitestV5Migration(vitestV5Plan)');
      expect(apply).toBeGreaterThan(branch.indexOf('ESLint migration failed.'));
      expect(apply).toBeGreaterThan(branch.indexOf('Prettier migration failed.'));
      expect(apply).toBeGreaterThan(branch.indexOf('Complete the tsup migration manually'));
    }
    expect(full.indexOf('applyRefreshedVitestV5Migration(vitestV5Plan)')).toBeGreaterThan(
      full.indexOf('checkVitestVersion(workspaceInfo.rootDir)'),
    );
  });
});
