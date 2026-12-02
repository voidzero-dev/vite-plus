import type { UserConfig } from 'tsdown';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const originalArgv = process.argv;

const packMocks = vi.hoisted(() => ({
  buildWithConfigs: vi.fn<() => Promise<void>>(async () => undefined),
  enableDebug: vi.fn<(debug: boolean | string | Array<string>) => void>(),
  globalLogger: { error: vi.fn<(...args: Array<unknown>) => void>() },
  resolveUserConfig: vi.fn<(config: UserConfig) => Promise<Array<never>>>(async () => []),
  resolveViteConfig: vi.fn<() => Promise<{ pack?: UserConfig | Array<UserConfig> } | undefined>>(
    async () => undefined,
  ),
}));

vi.mock('vite/pack', () => ({
  buildWithConfigs: packMocks.buildWithConfigs,
  enableDebug: packMocks.enableDebug,
  globalLogger: packMocks.globalLogger,
  resolveUserConfig: packMocks.resolveUserConfig,
}));

vi.mock('../resolve-vite-config.ts', () => ({
  resolveViteConfig: packMocks.resolveViteConfig,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  process.argv = ['node', 'pack-bin'];
});

afterEach(() => {
  process.argv = originalArgv;
});

it('preserves a non-array plugin object when dts is enabled', async () => {
  const userPlugin = { name: 'custom-user-plugin' };
  packMocks.resolveViteConfig.mockResolvedValueOnce({
    pack: { dts: true, plugins: userPlugin },
  });

  await import('../pack-bin.ts');

  expect(packMocks.resolveUserConfig).toHaveBeenCalledOnce();
  expect(packMocks.resolveUserConfig.mock.calls[0]?.[0].plugins).toEqual([
    userPlugin,
    expect.objectContaining({ name: 'vite-plus:external-dts-type-only' }),
  ]);
});

it('preserves a Promise plugin option when dts is enabled', async () => {
  const pluginPromise = Promise.resolve({ name: 'async-user-plugin' });
  packMocks.resolveViteConfig.mockResolvedValueOnce({
    pack: { dts: true, plugins: pluginPromise },
  });

  await import('../pack-bin.ts');

  expect(packMocks.resolveUserConfig).toHaveBeenCalledOnce();
  expect(packMocks.resolveUserConfig.mock.calls[0]?.[0].plugins).toEqual([
    pluginPromise,
    expect.objectContaining({ name: 'vite-plus:external-dts-type-only' }),
  ]);
});

it('appends the external dts plugin to an existing plugins array', async () => {
  const userPlugin = { name: 'array-user-plugin' };
  packMocks.resolveViteConfig.mockResolvedValueOnce({
    pack: { dts: true, plugins: [userPlugin] },
  });

  await import('../pack-bin.ts');

  expect(packMocks.resolveUserConfig).toHaveBeenCalledOnce();
  expect(packMocks.resolveUserConfig.mock.calls[0]?.[0].plugins).toEqual([
    [userPlugin],
    expect.objectContaining({ name: 'vite-plus:external-dts-type-only' }),
  ]);
});
