import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { templatesDir } from '../../utils/path.ts';

const generatorTemplateDir = path.join(templatesDir, 'generator');

function runTransition(directory: string, interactive: string) {
  return spawnSync(
    process.execPath,
    [
      path.join(generatorTemplateDir, 'bin/index.ts'),
      '--mode',
      'transition',
      '--skip-requests',
      '--offline',
    ],
    {
      cwd: directory,
      env: { ...process.env, VP_CREATE_INTERACTIVE: interactive },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    },
  );
}

describe('generator template', () => {
  // The scaffolded generator is executed directly with `node bin/index.ts`
  // (see discoverTemplate), so its imports must resolve under Node type
  // stripping, which does not remap `.js` specifiers to `.ts` files.
  // Allow slow CI startup and leave time to report the child process timeout.
  it('bin/index.ts runs directly with node', () => {
    const result = spawnSync(process.execPath, ['bin/index.ts', '--help'], {
      cwd: generatorTemplateDir,
      encoding: 'utf8',
      timeout: 30_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
    expect(result.status).toBe(0);
  }, 35_000);

  // Bingo's CLI selects transition mode in a directory that contains `.git`,
  // which overwrote an existing package.json before the starter set the mode.
  it('defaults to setup mode inside a git repository', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-generator-mode-'));
    try {
      fs.mkdirSync(path.join(directory, '.git'));
      const result = spawnSync(
        process.execPath,
        [path.join(generatorTemplateDir, 'bin/index.ts'), '--help'],
        {
          cwd: directory,
          env: { ...process.env, VP_CREATE_INTERACTIVE: '1' },
          encoding: 'utf8',
          timeout: 30_000,
        },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/Running --help for --mode setup/);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 35_000);

  it('re-applies the template to an existing project in transition mode', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-generator-transition-'));
    try {
      const packageJson = {
        name: '@demo/web',
        version: '1.2.3',
        private: true,
        scripts: { build: 'vp build' },
        dependencies: { react: '^19.0.0' },
      };
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(packageJson));
      fs.mkdirSync(path.join(directory, 'src'));
      fs.writeFileSync(path.join(directory, 'src/index.ts'), 'export const keep = 1;\n');

      // Both paths use Bingo's API, never its CLI, which can commit and push.
      for (const interactive of ['0', '1']) {
        const result = runTransition(directory, interactive);
        expect(result.error).toBeUndefined();
        expect(result.status, result.stdout + result.stderr).toBe(0);
        // produce() keeps the existing package.json fields and sets the
        // fields that the template owns. Only setup mode writes src/index.ts.
        expect(JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'))).toEqual({
          ...packageJson,
          type: 'module',
        });
        expect(fs.readFileSync(path.join(directory, 'src/index.ts'), 'utf8')).toBe(
          'export const keep = 1;\n',
        );
        expect(fs.existsSync(path.join(directory, 'tsconfig.json'))).toBe(true);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 65_000);

  // chmod has no effect on Windows, and root reads any file.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reads only the files that the template uses in transition mode',
    () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-generator-transition-'));
      const unreadable = path.join(directory, 'dist/bundle.js');
      try {
        fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'app' }));
        // Build output that the template never reads, such as dist/ at the
        // root of a large repository.
        fs.mkdirSync(path.join(directory, 'dist'));
        fs.writeFileSync(unreadable, 'export {};\n');
        fs.chmodSync(unreadable, 0o000);

        const result = runTransition(directory, '0');
        expect(result.error).toBeUndefined();
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(fs.existsSync(path.join(directory, 'tsconfig.json'))).toBe(true);
      } finally {
        fs.chmodSync(unreadable, 0o644);
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
    35_000,
  );

  it('names options it cannot infer in transition mode', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-generator-transition-'));
    try {
      const result = runTransition(directory, '0');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Missing or invalid template options: --name');
      expect(fs.readdirSync(directory)).toEqual([]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 35_000);
});
