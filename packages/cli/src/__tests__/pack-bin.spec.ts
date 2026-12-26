import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mismatch = 'The bundled tsdown supports another Rolldown.';

vi.mock('../pack-rolldown-range.ts', () => ({ describeRolldownMismatch: () => mismatch }));

function countReports(method: 'warn' | 'error'): number {
  return vi
    .mocked(console[method])
    .mock.calls.filter(([message]) => String(message).includes(mismatch)).length;
}

describe('the Rolldown version warning of `vp pack`', () => {
  const originalArgv = process.argv;
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-pack-bin-')));
    fs.writeFileSync(path.join(root, 'package.json'), '{ "name": "pack-bin", "type": "module" }');
    fs.writeFileSync(path.join(root, 'index.ts'), 'export const value = 1;\n');
    vi.resetModules();
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.spyOn(console, 'log').mockReturnValue();
    vi.spyOn(console, 'warn').mockReturnValue();
    vi.spyOn(console, 'error').mockReturnValue();
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = undefined;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Run `vp pack` in this process, and return its exit code and each report of the mismatch. */
  async function pack(config: string, ...flags: Array<string>) {
    fs.writeFileSync(path.join(root, 'vite.config.ts'), `export default { pack: ${config} };\n`);
    process.argv = ['node', 'vp', ...flags];
    await import('../pack-bin.ts');
    return {
      exitCode: process.exitCode,
      warnings: countReports('warn'),
      errors: countReports('error'),
    };
  }

  it('does not fail a default build', async () => {
    expect(await pack(`{ entry: 'index.ts' }`)).toEqual({
      exitCode: undefined,
      warnings: 1,
      errors: 0,
    });
    expect(fs.existsSync(path.join(root, 'dist'))).toBe(true);
  });

  it('fails a build with --fail-on-warn', async () => {
    expect(await pack(`{ entry: 'index.ts' }`, '--fail-on-warn')).toEqual({
      exitCode: 1,
      warnings: 0,
      errors: 1,
    });
  });

  it('fails a build with pack.failOnWarn', async () => {
    expect(await pack(`{ entry: 'index.ts', failOnWarn: true }`)).toEqual({
      exitCode: 1,
      warnings: 0,
      errors: 1,
    });
  });

  it('applies the settings of each pack config', async () => {
    const entry = `entry: 'index.ts'`;
    expect(
      await pack(
        `[{ ${entry}, outDir: 'quiet', logLevel: 'error' }, { ${entry} }, { ${entry}, outDir: 'strict', failOnWarn: true }]`,
      ),
    ).toEqual({ exitCode: 1, warnings: 1, errors: 1 });
  });

  it('accepts a build that suppresses the warning', async () => {
    expect(
      await pack(`{ entry: 'index.ts', failOnWarn: true, suppressWarnings: /another Rolldown/ }`),
    ).toEqual({ exitCode: undefined, warnings: 0, errors: 0 });
  });
});
