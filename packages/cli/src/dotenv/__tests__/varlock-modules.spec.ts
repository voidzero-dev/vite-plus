import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { importVarlock as ImportVarlock } from '../varlock-modules.ts';
import { supportedVarlockRange } from '../varlock.ts';

const VARLOCK = '/app/node_modules/varlock';

let importVarlock: typeof ImportVarlock;
let version: string;

beforeEach(async () => {
  vi.resetModules();
  version = supportedVarlockRange().replace('^', '');
  vi.doMock(import('../varlock.ts'), async (importOriginal) => ({
    ...(await importOriginal()),
    findVarlockPackage: () => ({ root: VARLOCK, cli: `${VARLOCK}/bin/cli.js`, version }),
  }));
  vi.doMock('@varlock/vite-integration', () => ({ varlockVitePlugin: () => [] }));
  ({ importVarlock } = await import('../varlock-modules.ts'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('importVarlock', () => {
  it('keeps the `NODE_ENV` of the command', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    // The runtime applies the env of `vp dotenv exec` again.
    vi.doMock('varlock/env', () => {
      delete process.env.NODE_ENV;
      return { getPreInjectionProcessEnv: () => ({ A: '1' }) };
    });
    const { userEnv } = await importVarlock('/app');
    expect(process.env.NODE_ENV).toBe('production');
    expect(userEnv()).toEqual({ A: '1' });
  });

  it('names the version when varlock does not load, and tries again', async () => {
    vi.doMock('varlock/env', () => {
      throw new Error('no such file');
    });
    await expect(importVarlock('/app')).rejects.toThrow(
      `Could not load varlock ${version} from ${VARLOCK}`,
    );
    vi.doMock('varlock/env', () => ({ getPreInjectionProcessEnv: () => ({}) }));
    expect((await importVarlock('/app')).userEnv()).toEqual({});
  });

  it('warns once about a version that Vite+ does not support', async () => {
    version = '0.1.0';
    vi.doMock('varlock/env', () => ({ getPreInjectionProcessEnv: () => ({}) }));
    const warn = vi.spyOn(console, 'warn').mockReturnValue();
    await importVarlock('/app');
    await importVarlock('/app');
    expect(warn.mock.calls).toEqual([[expect.stringContaining('varlock 0.1.0')]]);
  });
});
