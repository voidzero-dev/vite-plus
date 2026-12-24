import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VITEST_VERSION } from '../../utils/constants.ts';

// `migrateEslintToOxlint` reads the bundled oxlint version via
// `await import('../versions.js')`. In the built CLI that resolves to
// dist/versions.js (rewritten by the tsdown fix-versions-path plugin). In
// source-mode tests the file does not exist, so create a stub at the resolved
// source path (src/migration/versions.ts) for the duration of this spec —
// the same mechanism as toolchain-version-changes.spec.ts. The two specs may
// run in parallel, so the stub content is a superset of what either needs,
// and this spec additionally mocks the module so a stub written by the other
// spec can never change the converter pin under test.
const stubPath = vi.hoisted(() => new URL('../versions.ts', import.meta.url).pathname);

vi.mock(stubPath, () => ({
  versions: {
    oxlint: '1.99.0',
    // Keep in sync with STUB_BUNDLED_VITE in toolchain-version-changes.spec.ts.
    vite: '8.1.0',
    vitest: VITEST_VERSION,
  },
}));

vi.mock(import('../../utils/command.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  runCommandSilently: vi.fn<typeof runCommandSilently>(),
}));
vi.mock(import('../../utils/npm-config.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  fetchNpmResource: vi.fn<typeof fetchNpmResource>(),
}));

import { PackageManager } from '../../types/index.ts';
import { runCommandSilently } from '../../utils/command.ts';
import { fetchNpmResource } from '../../utils/npm-config.ts';
import { migrateEslintToOxlint } from '../migrator.ts';
import { createMigrationReport } from '../report.ts';

const mockRunCommandSilently = vi.mocked(runCommandSilently);
const mockFetchNpmResource = vi.mocked(fetchNpmResource);

// Content identical to the vi.mock factory above, so a stub this spec leaves
// on disk is indistinguishable from the mocked module.
const stubContent = `export const versions = ${JSON.stringify({
  oxlint: '1.99.0',
  vite: '8.1.0',
  vitest: VITEST_VERSION,
})};\n`;
const stubExisted = fs.existsSync(stubPath);
if (!stubExisted) {
  fs.writeFileSync(stubPath, stubContent);
}

afterAll(() => {
  if (!stubExisted && fs.existsSync(stubPath)) {
    fs.rmSync(stubPath);
  }
});

describe('migrateEslintToOxlint release-age gate (#4106)', () => {
  let tmpDir: string;
  // pnpm-workspace.yaml as it existed when the first `vp dlx @oxlint/migrate`
  // step installed the converter.
  let workspaceYamlAtDlx: string | undefined;

  beforeEach(() => {
    // The parallel toolchain-version-changes spec removes its own stub in its
    // afterAll; keep a stub on disk so the converter's dynamic import resolves.
    if (!fs.existsSync(stubPath)) {
      fs.writeFileSync(stubPath, stubContent);
    }
    vi.stubEnv('VP_CLI_BIN', undefined);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-eslint-age-'));
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      `${JSON.stringify({ name: 'fixture', private: true }, null, 2)}\n`,
    );
    fs.writeFileSync(path.join(tmpDir, 'eslint.config.mjs'), 'export default [];\n');
    // The registry lookup falls back to the bundled pin when unreachable.
    mockFetchNpmResource.mockRejectedValue(new Error('offline registry'));
    mockRunCommandSilently.mockImplementation(async () => {
      workspaceYamlAtDlx ??= fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8');
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    mockRunCommandSilently.mockReset();
    mockFetchNpmResource.mockReset();
    workspaceYamlAtDlx = undefined;
  });

  it('writes the pnpm exemptions before the pinned converter is installed', async () => {
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 10080\n');

    await expect(
      migrateEslintToOxlint(tmpDir, false, 'eslint.config.mjs', undefined, {
        silent: true,
        packageManager: PackageManager.pnpm,
        report: createMigrationReport(),
      }),
    ).resolves.toBe(true);

    expect(mockRunCommandSilently).toHaveBeenCalled();
    expect(mockRunCommandSilently.mock.calls[0][0]?.args.join(' ')).toContain(
      `dlx @oxlint/migrate@1.99.0`,
    );
    // Without the exemptions on disk first, pnpm quarantines the freshly
    // published converter pin (ERR_PNPM_NO_MATURE_MATCHING_VERSION) and the
    // whole migration aborts.
    expect(workspaceYamlAtDlx).toContain('minimumReleaseAgeExclude');
    expect(workspaceYamlAtDlx).toContain('@oxlint/*');
  });

  it('does not touch the workspace yaml when the age gate is off', async () => {
    fs.writeFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 0\n');

    await expect(
      migrateEslintToOxlint(tmpDir, false, 'eslint.config.mjs', undefined, {
        silent: true,
        packageManager: PackageManager.pnpm,
        report: createMigrationReport(),
      }),
    ).resolves.toBe(true);

    expect(workspaceYamlAtDlx).toBe('minimumReleaseAge: 0\n');
    expect(fs.readFileSync(path.join(tmpDir, 'pnpm-workspace.yaml'), 'utf8')).toBe(
      'minimumReleaseAge: 0\n',
    );
  });
});
