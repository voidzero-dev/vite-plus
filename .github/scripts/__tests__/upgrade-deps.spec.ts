/// <reference types="node" />

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { readJsonObject as readJson, requireJsonObject } from '../../../scripts/json.ts';

vi.mock('node:child_process', { spy: true });

test.each([false, true])(
  'runs the upgrade pipeline and retains metadata (install fails: %s)',
  async (failInstall) => {
    const root = resolve(import.meta.dirname, '../../..');
    const { root: tempDir, metaDir, cliPath, pluginPath, yukuPath } = createSyncFixture();
    onTestFinished(() => {
      vi.mocked(execFileSync).mockReset();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    // The snapshot fixtures that install the real varlock package.
    const varlockManifests = globSync(
      'crates/vp_cli_snapshots/tests/cli_snapshots/fixtures/dotenv_*/**/package.json',
      { cwd: root },
    ).filter((file) => readFileSync(join(root, file), 'utf8').includes('"varlock"'));
    for (const file of [
      'pnpm-workspace.yaml',
      'packages/tools/.upstream-versions.json',
      'packages/cli/src/utils/constants.ts',
      'crates/vp_pm_cli/src/package_manager/bootstrap.rs',
      'packages/cli/generate-install-lockfile.ts',
      'crates/vp_pm_cli/tests/package_manager_pin_verification.rs',
      'packages/cli/install-legacy.sh',
      'packages/cli/install-legacy.ps1',
      'docs/guide/dotenv.md',
      ...varlockManifests,
    ]) {
      mkdirSync(dirname(join(tempDir, file)), { recursive: true });
      copyFileSync(join(root, file), join(tempDir, file));
    }
    writeJson(cliPath, { ...readJson(cliPath), peerDependencies: { varlock: '^1.26.0' } });
    const nodeVersionPath = join(tempDir, '.node-version');
    writeFileSync(nodeVersionPath, '24.9.0\n');
    const packageJsonPath = join(tempDir, 'package.json');
    writeJson(packageJsonPath, { packageManager: 'pnpm@12.11.2' });
    const packageJsonBefore = readFileSync(packageJsonPath, 'utf8');
    const installerPath = join(tempDir, 'crates/vp_pm_cli/src/package_manager/bootstrap.rs');
    const oldPnpmVersion = /const PINNED_PNPM_VERSION: &str = "([^"]+)";/.exec(
      readFileSync(installerPath, 'utf8'),
    )![1];
    const oldPnpmIntegrity = /const PINNED_PNPM_INTEGRITY: &str = "([^"]+)";/.exec(
      readFileSync(installerPath, 'utf8'),
    )![1];
    const pnpmDigest = Buffer.alloc(64, 0xab);
    const constantsPath = join(tempDir, 'packages/cli/src/utils/constants.ts');
    const oldNativeDtsTypeScript = '7.0.0-beta';
    writeFileSync(
      constantsPath,
      readFileSync(constantsPath, 'utf8').replace(
        /(export const NATIVE_DTS_TYPESCRIPT_VERSION = ')[^']+(';)/,
        `$1${oldNativeDtsTypeScript}$2`,
      ),
    );
    const workspacePath = join(tempDir, 'pnpm-workspace.yaml');
    writeFileSync(
      workspacePath,
      readFileSync(workspacePath, 'utf8')
        .replace(/ {2}lint-staged: .+/, '  lint-staged: ^16.2.6')
        .replaceAll(/^ {2}oxc-(?:minify|transform): .+\n/gm, ''),
    );

    vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-12T12:00:00Z'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('UPGRADE_DEPS_META_DIR', metaDir);
    // Each run also covers one side of the oxc-node pin guard: a release that does not
    // contain the pinned commit leaves the pin alone.
    const pinnedOxcNode = JSON.parse(
      readFileSync(join(tempDir, 'packages/tools/.upstream-versions.json'), 'utf8'),
    )['oxc-node'].hash;
    const compareUrls: Array<string> = [];
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === 'https://nodejs.org/dist/index.json') {
        return Response.json([
          { version: 'v26.13.0', date: '2026-11-01', lts: 'Lithium' },
          { version: 'v24.9.0', date: '2026-11-01', lts: 'Krypton' },
          { version: 'v24.11.0-rc.1', date: '2026-11-01', lts: false },
          { version: 'v24.10.2', date: '2026-11-10', lts: 'Krypton' },
          { version: 'v24.10.3', date: '2026-11-11', lts: 'Krypton' },
        ]);
      }
      if (url.startsWith('https://api.github.com/repos/oxc-project/oxc-node/compare/')) {
        compareUrls.push(url);
        return Response.json({ status: failInstall ? 'diverged' : 'ahead' });
      }
      if (url.startsWith('https://api.github.com/repos/')) {
        return Response.json([{ name: 'v1.2.3', commit: { sha: 'a'.repeat(40) } }]);
      }
      if (url === 'https://registry.npmjs.org/vitest') {
        return Response.json({ versions: { '4.1.11': {}, '5.0.0': {} } });
      }
      if (url === 'https://registry.npmjs.org/pnpm') {
        return Response.json({
          'dist-tags': { latest: '12.11.2' },
          versions: { '12.11.2': {}, '10.99.0-beta.1': {}, '10.40.2': {}, '10.9.0': {} },
        });
      }
      if (url === 'https://registry.npmjs.org/pnpm/10.40.2') {
        return Response.json({
          version: '10.40.2',
          dist: { integrity: `sha512-${pnpmDigest.toString('base64')}` },
        });
      }
      if (url === 'https://registry.npmjs.org/-/package/typescript/dist-tags') {
        // Stable 7.0 predates native declaration emit. Standard peer matching
        // rejects the patch-level RC for `~7.1.0-0`, as npm does.
        return Response.json({
          latest: '7.0.3',
          rc: '7.1.1-rc',
          beta: '7.1.0-beta',
          next: '7.1.0-dev.20261201.1',
        });
      }
      if (url === 'https://registry.npmjs.org/@varlock/vite-integration/latest') {
        return Response.json({ version: '1.6.0', peerDependencies: { varlock: '^1.27.0' } });
      }
      if (url === 'https://registry.npmjs.org/varlock') {
        // The newest stable version in the peer range of the integration.
        return Response.json({
          versions: { '1.26.3': {}, '1.27.0': {}, '1.27.4': {}, '1.28.0-beta.1': {}, '2.0.0': {} },
        });
      }
      if (url === 'https://registry.npmjs.org/@tsdown/css/latest') {
        return Response.json({ dependencies: { lightningcss: '^1.33.0' } });
      }
      if (url === 'https://registry.npmjs.org/lint-staged/latest') {
        return Response.json({ version: '17.5.1' });
      }
      if (url === 'https://registry.npmjs.org/oxlint/latest') {
        return Response.json({ version: '1.88.0' });
      }
      if (url === 'https://registry.npmjs.org/@oxlint/plugins/latest') {
        throw new Error('@oxlint/plugins must use the selected oxlint version');
      }
      if (url === 'https://registry.npmjs.org/tsrs/next') {
        throw new Error('tsrs must use the latest dist-tag');
      }
      if (url === 'https://registry.npmjs.org/tsrs/latest') {
        return Response.json({ version: '7.1.0-beta.tsrs3' });
      }
      if (
        url === 'https://registry.npmjs.org/oxc-minify/latest' ||
        url === 'https://registry.npmjs.org/oxc-transform/latest'
      ) {
        throw new Error('Unused root catalog packages must not be updated');
      }
      if (url.startsWith('https://registry.npmjs.org/') && url.endsWith('/latest')) {
        return Response.json({ version: '1.2.3' });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const commands: Array<Array<string>> = [];
    let yukuAtFinalInstall;
    vi.mocked(execFileSync).mockImplementation((command, args) => {
      expect(command).toBe('pnpm');
      if (!Array.isArray(args)) {
        throw new Error('Expected pnpm command arguments');
      }
      commands.push([...args]);
      if (failInstall) {
        throw new Error('Installation failed');
      }
      if (args?.[0] === 'dedupe') {
        // The actual bundled plugin can change during dependency deduplication.
        writeJson(pluginPath, {
          dependencies: { yuku: '^0.29.0' },
          peerDependencies: { typescript: '~7.0.0 || ~7.1.0-0' },
        });
        writeJson(yukuPath, { version: '0.29.2' });
      }
      if (commands.length === 4) {
        yukuAtFinalInstall = requireJsonObject(readJson(cliPath).dependencies, cliPath).yuku;
      }
      return Buffer.from('');
    });

    vi.resetModules();
    const failure = await import('../upgrade-deps.ts').then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toEqual(failInstall ? new Error('Installation failed') : undefined);
    expect(commands).toEqual(
      failInstall
        ? [['install', '--no-frozen-lockfile']]
        : [
            ['install', '--no-frozen-lockfile'],
            ['tool', 'sync-remote'],
            ['dedupe'],
            ['install', '--no-frozen-lockfile'],
          ],
    );
    expect(compareUrls).toEqual([expect.stringContaining(`/compare/${pinnedOxcNode}...`)]);
    expect(yukuAtFinalInstall).toBe(failInstall ? undefined : '0.29.2');
    expect(readJson(cliPath)).toHaveProperty(
      ['dependencies', 'yuku'],
      failInstall ? '^0.27.0' : '0.29.2',
    );

    expect(readFileSync(workspacePath, 'utf8')).toContain('\n  lint-staged: ^17.5.1\n');
    expect(readFileSync(workspacePath, 'utf8')).toContain("\n  '@oxlint/plugins': =1.88.0\n");
    expect(readFileSync(workspacePath, 'utf8')).toContain('\n  oxlint: =1.88.0\n');
    expect(readFileSync(workspacePath, 'utf8')).toContain('\n  tsrs: =7.1.0-beta.tsrs3\n');
    expect(readFileSync(workspacePath, 'utf8')).toContain(
      "\n  '@varlock/vite-integration': 1.6.0\n",
    );
    expect(readFileSync(workspacePath, 'utf8')).toContain('\n  varlock: 1.27.4\n');
    // The peer range of vite-plus, the guide, and the fixtures follow the integration.
    expect(readJson(cliPath)).toHaveProperty(['peerDependencies', 'varlock'], '^1.27.0');
    expect(readFileSync(join(tempDir, 'docs/guide/dotenv.md'), 'utf8')).toContain(
      '`vp add "varlock@^1.27.0"`',
    );
    expect(varlockManifests).toHaveLength(6);
    for (const file of varlockManifests) {
      expect(readJson(join(tempDir, file))).toHaveProperty(['dependencies', 'varlock'], '1.27.4');
    }
    expect(readFileSync(nodeVersionPath, 'utf8')).toBe('24.10.2\n');
    expect(readFileSync(constantsPath, 'utf8')).toContain(
      `export const NATIVE_DTS_TYPESCRIPT_VERSION = '${failInstall ? oldNativeDtsTypeScript : '7.1.0-beta'}';`,
    );
    expect(readFileSync(installerPath, 'utf8')).toContain(
      'const PINNED_PNPM_VERSION: &str = "10.40.2";',
    );
    expect(readFileSync(installerPath, 'utf8')).toContain(
      `const PINNED_PNPM_INTEGRITY: &str = "sha512.${pnpmDigest.toString('hex')}";`,
    );
    expect(
      readFileSync(join(tempDir, 'packages/cli/generate-install-lockfile.ts'), 'utf8'),
    ).toContain("export const INSTALL_PNPM_VERSION = '10.40.2';");
    expect(
      readFileSync(
        join(tempDir, 'crates/vp_pm_cli/tests/package_manager_pin_verification.rs'),
        'utf8',
      ),
    ).toContain('const PINNED_PNPM_VERSION: &str = "10.40.2";');
    expect(readFileSync(packageJsonPath, 'utf8')).toBe(packageJsonBefore);
    const versions = JSON.parse(readFileSync(join(metaDir, 'versions.json'), 'utf8'));
    expect(versions['Node.js']).toEqual({ old: '24.9.0', new: '24.10.2' });
    expect(versions['pnpm (installer)']).toEqual({ old: oldPnpmVersion, new: '10.40.2' });
    expect(versions['pnpm installer integrity']).toEqual({
      old: oldPnpmIntegrity,
      new: `sha512.${pnpmDigest.toString('hex')}`,
    });
    expect(versions['lint-staged']).toEqual({ old: '16.2.6', new: '17.5.1' });
    expect(versions['@oxlint/plugins'].new).toBe('1.88.0');
    expect(versions['@oxlint/plugins'].new).toBe(versions.oxlint.new);
    expect(versions.tsrs.new).toBe('7.1.0-beta.tsrs3');
    expect(versions['@varlock/ci-env-info'].new).toBe('1.2.3');
    expect(versions['@varlock/vite-integration'].new).toBe('1.6.0');
    expect(versions.varlock.new).toBe('1.27.4');
    expect(versions['varlock (peer range)'].new).toBe('^1.27.0');
    expect(versions).not.toHaveProperty('oxc-minify');
    expect(versions).not.toHaveProperty('oxc-transform');
    expect(versions['oxc-node']).toEqual(
      failInstall
        ? { old: pinnedOxcNode, new: pinnedOxcNode }
        : { old: pinnedOxcNode, new: 'a'.repeat(40), tag: 'v1.2.3' },
    );
    expect(versions.yuku).toEqual(failInstall ? undefined : { old: '^0.27.0', new: '0.29.2' });
    expect(versions['typescript (native-preview migration)']).toEqual(
      failInstall ? undefined : { old: oldNativeDtsTypeScript, new: '7.1.0-beta' },
    );
    expect(readFileSync(join(metaDir, 'commit-message.txt'), 'utf8')).toContain(
      '- lint-staged: 16.2.6 -> 17.5.1',
    );
    expect(readFileSync(join(metaDir, 'pr-body.md'), 'utf8')).toContain(
      '| `lint-staged` | `16.2.6` | `17.5.1` |',
    );
    expect(readFileSync(join(metaDir, 'pr-body.md'), 'utf8')).toContain(
      `| \`pnpm (installer)\` | \`${oldPnpmVersion}\` | \`10.40.2\` |`,
    );
  },
);

function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function createSyncFixture() {
  const root = mkdtempSync(join(tmpdir(), 'vite-plus-sync-bundled-deps-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cliPath = join(root, 'packages/cli/package.json');
  const corePath = join(root, 'packages/core/package.json');
  const pluginPath = join(root, 'store/tsdown/node_modules/rolldown-plugin-dts/package.json');
  const yukuPath = join(dirname(pluginPath), 'node_modules/yuku/package.json');
  const vitePath = join(root, 'vite/packages/vite/package.json');
  const metaDir = join(root, 'meta');
  const versionsPath = join(metaDir, 'versions.json');
  writeJson(corePath, {
    version: '8.3.5001',
    dependencies: { postcss: '^8.5.6' },
    optionalDependencies: { fsevents: '~2.3.3', 'napi-windows-process-start-time': '^0.1.0' },
    bundledVersions: { vite: '8.3.5' },
  });
  writeJson(cliPath, {
    dependencies: { yuku: '^0.27.0', postcss: '^8.5.6' },
    devDependencies: { 'rolldown-plugin-dts': '^0.28.0' },
  });
  writeJson(join(root, 'store/tsdown/package.json'), { name: 'tsdown', version: '0.23.0' });
  writeJson(pluginPath, {
    dependencies: { yuku: '~0.28.0' },
  });
  writeJson(yukuPath, { version: '0.28.1' });
  // The CLI's existing Yuku dependency is not the version used by the bundled plugin.
  writeJson(join(root, 'packages/cli/node_modules/yuku/package.json'), {
    version: '0.27.0',
  });
  // A pnpm-style symlink ensures resolution starts at the real tsdown package.
  mkdirSync(join(root, 'packages/cli/node_modules'), { recursive: true });
  symlinkSync(
    join(root, 'store/tsdown'),
    join(root, 'packages/cli/node_modules/tsdown'),
    'junction',
  );
  writeJson(join(root, 'packages/cli/node_modules/rolldown-plugin-dts/package.json'), {
    dependencies: { yuku: '^0.26.1' },
  });
  writeJson(vitePath, {
    version: '8.3.5',
    dependencies: { postcss: '^8.5.28' },
    optionalDependencies: { fsevents: '~2.4.0', 'napi-windows-process-start-time': '^0.1.1' },
  });
  writeJson(versionsPath, { oxlint: { old: '1.86.0', new: '1.87.0' } });
  writeFileSync(
    join(root, 'pnpm-workspace.yaml'),
    "catalog:\n  '@oxc-project/runtime': =0.161.0\n  '@oxc-project/types': =0.161.0\n",
  );
  const run = () =>
    execFileSync(
      process.execPath,
      [resolve(import.meta.dirname, '../upgrade-deps.ts'), '--sync-bundled-deps'],
      {
        cwd: root,
        env: { ...process.env, UPGRADE_DEPS_META_DIR: metaDir },
        encoding: 'utf8',
        stdio: 'pipe',
      },
    );
  return { root, cliPath, corePath, pluginPath, yukuPath, vitePath, metaDir, versionsPath, run };
}

test('pins Yuku, syncs Vite ranges, and preserves upgrade metadata', () => {
  const fixture = createSyncFixture();
  const { cliPath, corePath, versionsPath, metaDir, run } = fixture;
  run();
  expect(readJson(corePath)).toEqual({
    // The bundled Vite did not change, so the release counter stays.
    version: '8.3.5001',
    dependencies: { postcss: '^8.5.28' },
    optionalDependencies: { fsevents: '~2.4.0', 'napi-windows-process-start-time': '^0.1.1' },
    bundledVersions: { vite: '8.3.5' },
  });
  expect(readJson(cliPath)).toEqual({
    // The bundled `@tsdown/css` shares the PostCSS range of Vite.
    dependencies: { yuku: '0.28.1', postcss: '^8.5.28' },
    devDependencies: { 'rolldown-plugin-dts': '^0.28.0' },
  });
  expect(readJson(versionsPath)).toEqual({
    oxlint: { old: '1.86.0', new: '1.87.0' },
    '@oxc-project/runtime': { old: '0.161.0', new: '0.161.0' },
    '@oxc-project/types': { old: '0.161.0', new: '0.161.0' },
    yuku: { old: '^0.27.0', new: '0.28.1' },
    postcss: { old: '^8.5.6', new: '^8.5.28' },
    fsevents: { old: '~2.3.3', new: '~2.4.0' },
    'napi-windows-process-start-time': { old: '^0.1.0', new: '^0.1.1' },
  });
  expect(readFileSync(join(metaDir, 'pr-body.md'), 'utf8')).toContain(
    '| `yuku` | `^0.27.0` | `0.28.1` |',
  );

  // A second pass after lockfile deduplication must retain the original ranges.
  writeJson(fixture.pluginPath, {
    dependencies: { yuku: '^0.29.0' },
  });
  writeJson(fixture.yukuPath, { version: '0.29.2' });
  run();
  expect(readJson(cliPath)).toHaveProperty(['dependencies', 'yuku'], '0.29.2');
  expect(readJson(versionsPath).yuku).toEqual({ old: '^0.27.0', new: '0.29.2' });
  expect(readFileSync(join(metaDir, 'commit-message.txt'), 'utf8')).toContain(
    '- yuku: ^0.27.0 -> 0.29.2',
  );
  const before = readFileSync(corePath, 'utf8');
  run();
  expect(readFileSync(corePath, 'utf8')).toBe(before);
});

test('restarts the core version counter when the bundled Vite changes', () => {
  const fixture = createSyncFixture();
  const { corePath, versionsPath, metaDir, run } = fixture;
  writeJson(fixture.vitePath, { ...readJson(fixture.vitePath), version: '8.4.2' });
  run();
  expect(readJson(corePath).version).toBe('8.4.2000');
  expect(readJson(corePath).bundledVersions).toEqual({ vite: '8.4.2' });
  expect(readJson(versionsPath)['@voidzero-dev/vite-plus-core']).toEqual({
    old: '8.3.5001',
    new: '8.4.2000',
  });
  expect(readFileSync(join(metaDir, 'pr-body.md'), 'utf8')).toContain(
    '| `@voidzero-dev/vite-plus-core` | `8.3.5001` | `8.4.2000` |',
  );

  // A second pass keeps the recorded old version and the encoded version.
  run();
  expect(readJson(corePath).version).toBe('8.4.2000');
  expect(readJson(versionsPath)['@voidzero-dev/vite-plus-core']).toEqual({
    old: '8.3.5001',
    new: '8.4.2000',
  });
});

test('starts the vp counter when the bundled Vite is a prerelease', () => {
  const fixture = createSyncFixture();
  writeJson(fixture.vitePath, { ...readJson(fixture.vitePath), version: '9.0.0-beta.3' });
  fixture.run();
  expect(readJson(fixture.corePath).version).toBe('9.0.0-beta.3.vp.0');
  expect(readJson(fixture.corePath).bundledVersions).toEqual({ vite: '9.0.0-beta.3' });
});

test('fails without writing core when the Vite source has no version', () => {
  const fixture = createSyncFixture();
  const { version: _, ...vite } = readJson(fixture.vitePath);
  writeJson(fixture.vitePath, vite);
  const before = readFileSync(fixture.corePath, 'utf8');
  expect(fixture.run).toThrow('Missing version');
  expect(readFileSync(fixture.corePath, 'utf8')).toBe(before);
});

test('updates the Yuku pin when its installed version changes within the same range', () => {
  const { cliPath, yukuPath, versionsPath, run } = createSyncFixture();
  run();
  writeJson(yukuPath, { version: '0.28.2' });
  run();
  expect(readJson(cliPath)).toHaveProperty(['dependencies', 'yuku'], '0.28.2');
  expect(readJson(versionsPath).yuku).toEqual({ old: '^0.27.0', new: '0.28.2' });
});

test.each([undefined, '', ' '])(
  'fails without writing the manifests for an invalid Yuku version: %s',
  (version) => {
    const { cliPath, corePath, yukuPath, versionsPath, run } = createSyncFixture();
    writeJson(yukuPath, { version });
    const before = [cliPath, corePath].map((file) => readFileSync(file, 'utf8'));
    expect(run).toThrow('Missing version');
    expect([cliPath, corePath].map((file) => readFileSync(file, 'utf8'))).toEqual(before);
    expect(readJson(versionsPath)).toEqual({
      oxlint: { old: '1.86.0', new: '1.87.0' },
    });
  },
);

test.each([
  { source: 'pluginPath', field: 'dependencies', name: 'yuku' },
  { source: 'vitePath', field: 'dependencies', name: 'postcss' },
  { source: 'vitePath', field: 'optionalDependencies', name: 'fsevents' },
  { source: 'vitePath', field: 'optionalDependencies', name: 'napi-windows-process-start-time' },
] as const)(
  'fails without writing the manifests when upstream removes $name',
  ({ source, field, name }) => {
    const fixture = createSyncFixture();
    const pkg = readJson(fixture[source]);
    const dependencies = requireJsonObject(pkg[field], field);
    delete dependencies[name];
    writeJson(fixture[source], pkg);
    const manifests = [fixture.cliPath, fixture.corePath];
    const before = manifests.map((file) => readFileSync(file, 'utf8'));
    expect(fixture.run).toThrow('review the bundle externals');
    expect(manifests.map((file) => readFileSync(file, 'utf8'))).toEqual(before);
    expect(readJson(fixture.versionsPath)).toEqual({
      oxlint: { old: '1.86.0', new: '1.87.0' },
    });
  },
);
