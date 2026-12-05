import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/command.ts', () => ({
  runCommandSilently: vi.fn<typeof runCommandSilently>(),
}));

import { runCommandSilently } from '../../utils/command.ts';
import type { EsbuildMinifierState } from '../compat/esbuild-minify.ts';
import { LINT_CONFIG_RESULT_PREFIX } from '../compat/protocol.ts';
import {
  checkRolldownCompatibility,
  readLintConfigInWorker,
  ROLLDOWN_COMPAT_RESULT_PREFIX,
} from '../compat/runner.ts';
import { createMigrationReport } from '../report.ts';

const mockRunCommandSilently = vi.mocked(runCommandSilently);

function mockWorkerOutput(stdout: string, exitCode = 0): void {
  mockRunCommandSilently.mockResolvedValue({
    exitCode,
    stdout: Buffer.from(stdout),
    stderr: Buffer.alloc(0),
  });
}

interface CompatWorkerResult {
  warnings: Array<string>;
  esbuildMinifiers: Array<EsbuildMinifierState>;
  esbuildSettings: Array<string>;
}

function compatWorkerOutput(result: CompatWorkerResult) {
  return {
    exitCode: 0,
    stdout: Buffer.from(`${ROLLDOWN_COMPAT_RESULT_PREFIX}${JSON.stringify(result)}\n`),
    stderr: Buffer.alloc(0),
  };
}

beforeEach(() => {
  mockRunCommandSilently.mockReset();
});

describe('checkRolldownCompatibility', () => {
  it('merges warnings returned by the isolated config worker', async () => {
    mockWorkerOutput(
      `project config output\n${ROLLDOWN_COMPAT_RESULT_PREFIX}{"warnings":["manualChunks warning"]}\n`,
    );
    const report = createMigrationReport();

    await checkRolldownCompatibility('/project', report);

    expect(report.warnings).toEqual(['manualChunks warning']);
    expect(mockRunCommandSilently).toHaveBeenCalledWith({
      command: process.execPath,
      // fileURLToPath yields OS-native separators: '/' on POSIX, '\' on Windows.
      // The worker must resolve as the emitted sibling `migration/compat/worker.js`,
      // never the doubled `migration/compat/compat/worker.js` that `./compat/worker.js`
      // produces relative to this module's own directory.
      args: [expect.stringMatching(/migration[/\\]compat[/\\]worker\.js$/), '/project'],
      cwd: '/project',
      envs: process.env,
      // A wedged config worker (e.g. a blocking plugin factory in a project
      // whose local vite-plus predates the skip handshake) must not hang the
      // migration; the runner opts into the kill-after-timeout path.
      timeoutMs: expect.any(Number),
    });

    const [{ args }] = mockRunCommandSilently.mock.calls[0];
    expect(args[0]).not.toMatch(/compat[/\\]compat/);
  });

  it.each([
    ['vite.config.cjs', `module.exports = { build: { minify: 'esbuild' } };\n`, ['bundle']],
    ['vite.config.js', `module.exports = { build: { minify: 'esbuild' } };\n`, ['bundle']],
    ['vite.config.js', `export default { build: { minify: 'esbuild' } };\n`, []],
    [
      'vite.config.ts',
      `import { defineConfig } from 'vite';\nexport default defineConfig({});\n`,
      [],
    ],
  ])(
    'chooses the config loader for %s before the config runs',
    async (file, config, loaderArgs) => {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-compat-loader-'));
      try {
        fs.writeFileSync(path.join(rootDir, file), config);
        mockWorkerOutput(`${ROLLDOWN_COMPAT_RESULT_PREFIX}{"warnings":[]}\n`);

        await checkRolldownCompatibility(rootDir, createMigrationReport());

        // The runner loader cannot run CommonJS, and a retry in the same
        // process would run the config twice.
        expect(mockRunCommandSilently).toHaveBeenCalledTimes(1);
        expect(mockRunCommandSilently.mock.calls[0][0].args.slice(1)).toEqual([
          rootDir,
          ...loaderArgs,
        ]);
      } finally {
        fs.rmSync(rootDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['vite build --ssr ./server.js', true],
    ['vp build --outDir dist/server --ssr src/entry-server.ts', true],
    ['vite build && vite build --ssr src/entry-server.ts', true],
    ['vite build', false],
    ['vite build && node scripts/prerender.js --ssr', false],
  ])('checks a separate SSR build for the script %j: %s', async (script, ssr) => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-compat-ssr-'));
    try {
      fs.writeFileSync(
        path.join(rootDir, 'package.json'),
        JSON.stringify({ scripts: { build: script } }),
      );
      fs.writeFileSync(path.join(rootDir, 'vite.config.js'), 'export default {};\n');
      mockWorkerOutput(`${ROLLDOWN_COMPAT_RESULT_PREFIX}{"warnings":[]}\n`);

      await checkRolldownCompatibility(rootDir, createMigrationReport());

      expect(mockRunCommandSilently.mock.calls.map(([{ args }]) => args.slice(1))).toEqual(
        ssr ? [[rootDir], [rootDir, 'ssr']] : [[rootDir]],
      );
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('adds the SSR environment that a separate SSR build resolves', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-compat-ssr-'));
    try {
      fs.writeFileSync(
        path.join(rootDir, 'package.json'),
        JSON.stringify({ scripts: { 'build:server': 'vite build --ssr ./server.js' } }),
      );
      // The client sets its own minifier. The SSR build inherits the top-level
      // esbuild minifier, and a plugin adds `pure` only for that build.
      mockRunCommandSilently
        .mockResolvedValueOnce(
          compatWorkerOutput({
            warnings: ['manualChunks warning'],
            esbuildMinifiers: [{ option: 'cssMinify', topLevel: false, environments: ['client'] }],
            esbuildSettings: ['drop'],
          }),
        )
        .mockResolvedValueOnce(
          compatWorkerOutput({
            warnings: ['manualChunks warning'],
            esbuildMinifiers: [
              { option: 'minify', topLevel: true, environments: ['ssr'] },
              { option: 'cssMinify', topLevel: false, environments: ['client'] },
            ],
            esbuildSettings: ['drop', 'pure'],
          }),
        );
      const report = createMigrationReport();

      await expect(checkRolldownCompatibility(rootDir, report)).resolves.toEqual({
        minifiers: [
          { option: 'minify', topLevel: true, environments: ['ssr'] },
          { option: 'cssMinify', topLevel: false, environments: ['client'] },
        ],
        settings: ['drop', 'pure'],
      });
      expect(report.warnings).toEqual(['manualChunks warning']);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('returns the esbuild minifiers and settings that the worker resolved', async () => {
    mockWorkerOutput(
      `${ROLLDOWN_COMPAT_RESULT_PREFIX}{"warnings":[],"esbuildMinifiers":[{"option":"minify","topLevel":false,"environments":["client"]},{"option":"unknown","topLevel":true,"environments":[]},"minify",{"option":"cssMinify","topLevel":true,"environments":[]},{"option":"minify","topLevel":"yes","environments":[]},{"option":"minify","topLevel":true,"environments":[1]}],"esbuildSettings":["drop",1]}\n`,
    );

    await expect(checkRolldownCompatibility('/project', createMigrationReport())).resolves.toEqual({
      minifiers: [
        { option: 'minify', topLevel: false, environments: ['client'] },
        { option: 'cssMinify', topLevel: true, environments: [] },
      ],
      settings: ['drop'],
    });
  });

  it('skips compatibility checking when project config crashes the worker', async () => {
    mockWorkerOutput(`${ROLLDOWN_COMPAT_RESULT_PREFIX}{"warnings":["incomplete result"]}\n`, 7);
    const report = createMigrationReport();

    await expect(checkRolldownCompatibility('/project', report)).resolves.toBeUndefined();
    expect(report.warnings).toEqual([]);
  });

  it('skips compatibility checking when the worker cannot start', async () => {
    mockRunCommandSilently.mockRejectedValue(new Error('spawn failed'));
    const report = createMigrationReport();

    await expect(checkRolldownCompatibility('/project', report)).resolves.toBeUndefined();
    expect(report.warnings).toEqual([]);
  });
});

describe('readLintConfigInWorker', () => {
  it.each([null, { rules: { 'vite-plus/prefer-vite-plus-imports': 'off' } }])(
    'reads lint metadata %j after project output',
    async (lint) => {
      mockWorkerOutput(`project output\n${LINT_CONFIG_RESULT_PREFIX}${JSON.stringify({ lint })}\n`);
      expect(await readLintConfigInWorker('/project')).toEqual(lint ?? undefined);
      expect(mockRunCommandSilently).toHaveBeenCalledWith({
        command: process.execPath,
        args: [expect.stringMatching(/migration[/\\]compat[/\\]worker\.js$/), '/project', 'lint'],
        cwd: '/project',
        envs: process.env,
        timeoutMs: 30_000,
      });
    },
  );

  it('rejects a crashed worker even if it emitted metadata', async () => {
    mockWorkerOutput(`${LINT_CONFIG_RESULT_PREFIX}{"lint":null}\n`, 7);
    await expect(readLintConfigInWorker('/project')).rejects.toThrow('exited with code 7');
  });

  it.each(['', '{', '{}', '{"lint":[]}'])(
    'rejects missing or invalid metadata %j',
    async (json) => {
      mockWorkerOutput(json ? `${LINT_CONFIG_RESULT_PREFIX}${json}\n` : '');
      await expect(readLintConfigInWorker('/project')).rejects.toThrow(
        'did not return lint metadata',
      );
    },
  );

  it.each(['spawn failed', 'Command timed out'])('reports worker failure: %s', async (message) => {
    mockRunCommandSilently.mockRejectedValue(new Error(message));
    await expect(readLintConfigInWorker('/project')).rejects.toThrow(message);
  });
});
