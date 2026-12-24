import { getEnvs } from '@voidzero-dev/vite-task-client';
import type { InlineConfig } from 'vite/pack';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadRunnerEnvs } from '../pack-env.js';

vi.mock('@voidzero-dev/vite-task-client', { spy: true });

const runnerEnvs: Record<string, string> = {
  APP_FOO: 'app',
  CJS_FOO: 'cjs',
  VITE_PACK_FOO: 'pack',
};

function requestedPrefixes(config: InlineConfig): Array<unknown> {
  loadRunnerEnvs(config);
  return vi.mocked(getEnvs).mock.calls.map(([query]) => query);
}

describe('loadRunnerEnvs', () => {
  beforeEach(() => {
    vi.mocked(getEnvs).mockImplementation((query) => {
      const prefix = typeof query === 'string' ? query : query.prefix;
      return Object.fromEntries(
        Object.entries(runnerEnvs).filter(([name]) => name.startsWith(prefix)),
      );
    });
    for (const name of Object.keys(runnerEnvs)) {
      vi.stubEnv(name, undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('copies only the variables that match a prefix', () => {
    loadRunnerEnvs({ envPrefix: ['APP_', 'CJS_'] });
    expect(process.env.APP_FOO).toBe('app');
    expect(process.env.CJS_FOO).toBe('cjs');
    expect(process.env.VITE_PACK_FOO).toBeUndefined();
  });

  it('keeps a value that the command sets, as in `APP_FOO=inline vp pack`', () => {
    vi.stubEnv('APP_FOO', 'inline');
    loadRunnerEnvs({ envPrefix: 'APP_' });
    expect(process.env.APP_FOO).toBe('inline');
  });

  it('requests the prefix that each format uses', () => {
    expect(
      requestedPrefixes({ envPrefix: 'APP_', format: { esm: {}, cjs: { envPrefix: 'CJS_' } } }),
    ).toEqual([{ prefix: 'APP_' }, { prefix: 'CJS_' }]);
  });

  it('does not request a prefix that every format replaces', () => {
    expect(
      requestedPrefixes({ envPrefix: 'APP_', format: { cjs: { envPrefix: 'CJS_' } } }),
    ).toEqual([{ prefix: 'CJS_' }]);
  });

  it('requests nothing for an empty prefix list', () => {
    expect(requestedPrefixes({ envPrefix: [] })).toEqual([]);
  });
});
