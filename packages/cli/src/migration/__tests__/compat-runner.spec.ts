import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/command.ts', () => ({
  runCommandSilently: vi.fn<typeof runCommandSilently>(),
}));
// `/project` does not exist on disk. The check needs a Vite config to start a worker.
vi.mock(import('../../resolve-vite-config.ts'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    findViteConfig: (dir) =>
      dir === '/project' ? '/project/vite.config.ts' : original.findViteConfig(dir),
  };
});

import { runCommandSilently } from '../../utils/command.ts';
import { LINT_CONFIG_RESULT_PREFIX } from '../compat/protocol.ts';
import type { CompatResult } from '../compat/runner.ts';
import {
  checkProjects,
  checkRolldownCompatibility,
  readLintConfigInWorker,
  ROLLDOWN_COMPAT_RESULT_PREFIX,
} from '../compat/runner.ts';

const mockRunCommandSilently = vi.mocked(runCommandSilently);

function workerOutput(stdout: string, exitCode = 0) {
  return { exitCode, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
}

function mockWorkerOutput(stdout: string, exitCode = 0): void {
  mockRunCommandSilently.mockResolvedValue(workerOutput(stdout, exitCode));
}

function compatWorkerOutput(result: CompatResult) {
  return workerOutput(`${ROLLDOWN_COMPAT_RESULT_PREFIX}${JSON.stringify(result)}\n`);
}

beforeEach(() => {
  mockRunCommandSilently.mockReset();
});

describe('checkProjects', () => {
  it('checks every project and runs two checks at once', async () => {
    const projects = Array.from({ length: 5 }, (_, index) => `/project-${index}`);
    let running = 0;
    let mostRunning = 0;

    const results = await checkProjects(projects, async (projectPath) => {
      running += 1;
      mostRunning = Math.max(mostRunning, running);
      await setImmediate();
      running -= 1;
      return `${projectPath} checked`;
    });

    expect(mostRunning).toBe(2);
    expect(projects.map((project) => results.get(project))).toEqual(
      projects.map((project) => `${project} checked`),
    );
  });

  it('runs two workers at once for projects with a separate SSR build', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-compat-ssr-'));
    try {
      const projects = ['first', 'second'].map((name) => path.join(rootDir, name));
      for (const project of projects) {
        fs.mkdirSync(project);
        fs.writeFileSync(
          path.join(project, 'package.json'),
          JSON.stringify({ scripts: { build: 'vite build --ssr ./server.js' } }),
        );
        fs.writeFileSync(path.join(project, 'vite.config.js'), 'export default {};\n');
      }
      let running = 0;
      let mostRunning = 0;
      mockRunCommandSilently.mockImplementation(async () => {
        running += 1;
        mostRunning = Math.max(mostRunning, running);
        await setImmediate();
        running -= 1;
        return workerOutput(`${ROLLDOWN_COMPAT_RESULT_PREFIX}{"warnings":[]}\n`);
      });

      await checkProjects(projects, checkRolldownCompatibility);

      expect(mockRunCommandSilently).toHaveBeenCalledTimes(4);
      expect(mostRunning).toBe(2);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe('checkRolldownCompatibility', () => {
  it('returns the warnings from the isolated config worker', async () => {
    mockWorkerOutput(
      `project config output\n${ROLLDOWN_COMPAT_RESULT_PREFIX}{"warnings":["manualChunks warning"]}\n`,
    );

    expect((await checkRolldownCompatibility('/project'))?.warnings).toEqual([
      'manualChunks warning',
    ]);
    expect(mockRunCommandSilently).toHaveBeenCalledWith({
      command: process.execPath,
      // fileURLToPath yields OS-native separators: '/' on POSIX, '\' on Windows.
      // The worker must resolve as the emitted sibling `migration/compat/worker.js`,
      // never the doubled `migration/compat/compat/worker.js` that `./compat/worker.js`
      // produces relative to this module's own directory.
      args: [
        '--max-semi-space-size=1',
        expect.stringMatching(/migration[/\\]compat[/\\]worker\.js$/),
        '/project',
      ],
      cwd: '/project',
      envs: process.env,
      // A wedged config worker (e.g. a blocking plugin factory in a project
      // whose local vite-plus predates the skip handshake) must not hang the
      // migration; the runner opts into the kill-after-timeout path.
      timeoutMs: expect.any(Number),
    });
  });

  it('does not start a worker for a project without a Vite config', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-compat-no-config-'));
    try {
      await expect(checkRolldownCompatibility(rootDir)).resolves.toBeUndefined();
      expect(mockRunCommandSilently).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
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

        await checkRolldownCompatibility(rootDir);

        // The runner loader cannot run CommonJS, and a retry in the same
        // process would run the config twice.
        expect(mockRunCommandSilently).toHaveBeenCalledTimes(1);
        expect(mockRunCommandSilently.mock.calls[0][0].args.slice(2)).toEqual([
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

      await checkRolldownCompatibility(rootDir);

      expect(mockRunCommandSilently.mock.calls.map(([{ args }]) => args.slice(2))).toEqual(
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
      fs.writeFileSync(path.join(rootDir, 'vite.config.js'), 'export default {};\n');
      // The client sets its own minifier. The SSR build inherits the top-level
      // esbuild minifier, and a plugin adds `pure` only for that build.
      mockRunCommandSilently
        .mockResolvedValueOnce(
          compatWorkerOutput({
            warnings: ['manualChunks warning'],
            esbuild: {
              minifiers: [{ option: 'cssMinify', topLevel: false, environments: ['client'] }],
              settings: ['drop'],
            },
          }),
        )
        .mockResolvedValueOnce(
          compatWorkerOutput({
            warnings: ['other warning'],
            esbuild: {
              minifiers: [
                { option: 'minify', topLevel: true, environments: ['ssr'] },
                { option: 'cssMinify', topLevel: false, environments: ['client'] },
              ],
              settings: ['drop', 'pure'],
            },
          }),
        );

      // The client resolution reports the compatibility warnings.
      await expect(checkRolldownCompatibility(rootDir)).resolves.toEqual({
        warnings: ['manualChunks warning'],
        esbuild: {
          minifiers: [
            { option: 'minify', topLevel: true, environments: ['ssr'] },
            { option: 'cssMinify', topLevel: false, environments: ['client'] },
          ],
          settings: ['drop', 'pure'],
        },
      });
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('returns the esbuild minifiers and settings that the worker resolved', async () => {
    mockWorkerOutput(
      `${ROLLDOWN_COMPAT_RESULT_PREFIX}{"warnings":[],"esbuild":{"minifiers":[{"option":"minify","topLevel":false,"environments":["client"]},{"option":"unknown","topLevel":true,"environments":[]},"minify",{"option":"cssMinify","topLevel":true,"environments":[]},{"option":"minify","topLevel":"yes","environments":[]},{"option":"minify","topLevel":true,"environments":[1]}],"settings":["drop",1]}}\n`,
    );

    await expect(checkRolldownCompatibility('/project')).resolves.toEqual({
      warnings: [],
      esbuild: {
        minifiers: [
          { option: 'minify', topLevel: false, environments: ['client'] },
          { option: 'cssMinify', topLevel: true, environments: [] },
        ],
        settings: ['drop'],
      },
    });
  });

  it('skips compatibility checking when project config crashes the worker', async () => {
    mockWorkerOutput(`${ROLLDOWN_COMPAT_RESULT_PREFIX}{"warnings":["incomplete result"]}\n`, 7);

    await expect(checkRolldownCompatibility('/project')).resolves.toBeUndefined();
  });

  it('skips compatibility checking when the worker cannot start', async () => {
    mockRunCommandSilently.mockRejectedValue(new Error('spawn failed'));

    await expect(checkRolldownCompatibility('/project')).resolves.toBeUndefined();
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
        args: [
          '--max-semi-space-size=1',
          expect.stringMatching(/migration[/\\]compat[/\\]worker\.js$/),
          '/project',
          'lint',
        ],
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
