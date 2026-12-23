import { assert, expect, test } from 'vitest';

// `vite-plus/pack` re-exports the tsdown build bundled into core, so it must keep tsdown's runtime API.
test('exposes every tsdown value export from vite-plus/pack', async () => {
  const [pack, tsdown] = await Promise.all([import('../pack.ts'), import('tsdown')]);
  const expected = Object.keys(tsdown).filter((key) => key !== 'default');
  expect(expected.length, 'sanity: tsdown should expose value exports').toBeGreaterThan(0);
  const available = new Map(Object.entries(pack));
  const missing = expected.filter((key) => available.get(key) === undefined);
  expect(missing, 'tsdown value exports missing from vite-plus/pack').toEqual([]);
});

test('keeps the tsdown integration functions available to existing callers', async () => {
  const { buildWithConfigs, resolveUserConfig } = await import('../pack.ts');
  expect(buildWithConfigs).toBeTypeOf('function');
  expect(resolveUserConfig).toBeTypeOf('function');
});

test('resolves old dependency and declaration options after merging format overrides', async () => {
  const { defineConfig, resolveUserConfig } = await import('../pack.ts');
  const bundled = 'bundled';
  const noExternal = (id: string) => id === bundled;
  const dts = { emitDtsOnly: true, incremental: false, tsc: { eager: true } };
  const config = defineConfig({
    entry: [import.meta.filename],
    logLevel: 'silent',
    external: ['external'],
    deps: { onlyBundle: [bundled] },
    format: { esm: { noExternal, dts: { ...dts, parallel: true } }, cjs: { dts: false } },
  });
  const [esm, cjs] = await resolveUserConfig(config, {}, new Set());
  expect(esm.deps.neverBundle).toEqual(['external']);
  expect(esm.deps.alwaysBundle).toBe(noExternal);
  expect(esm.deps.onlyBundle).toEqual(['bundled']);
  expect(esm.dts).toMatchObject({ dtsOnly: true, tsc: { eager: true, parallel: true } });
  expect(esm.dts).not.toHaveProperty('tsc.incremental');
  expect(cjs.deps.neverBundle).toEqual(['external']);
  expect(cjs.deps.alwaysBundle).toBeUndefined();
  expect(cjs.dts).toBe(false);
});

test('preserves old dtsOnly precedence without mutating shared configuration', async () => {
  const { resolveUserConfig } = await import('../pack.ts');
  const dts = Object.freeze({ dtsOnly: false, dtsInput: true, incremental: true });
  const [config] = await resolveUserConfig(
    { entry: [import.meta.filename], logLevel: 'silent', dts },
    {},
    new Set(),
  );
  expect(config.dts).toMatchObject({ dtsOnly: true, tsc: { incremental: true } });
  expect(dts.dtsOnly).toBe(false);
});

test('applies cjsDefault after format overrides without changing shared options', async () => {
  const { defineConfig, resolveUserConfig } = await import('../pack.ts');
  const dts = Object.freeze({ parallel: true });
  const outputOptions = Object.freeze({ sourcemap: true });
  const config = defineConfig({
    entry: [import.meta.filename],
    logLevel: 'silent',
    cjsDefault: false,
    format: { esm: { cjsDefault: true }, cjs: {} },
    dts,
    outputOptions,
  });
  const [esm, cjs] = await resolveUserConfig(config, {}, new Set());
  expect(esm.outputOptions).toEqual({ sourcemap: true });
  expect(esm.dts).not.toHaveProperty('cjsDefault');
  expect(cjs.outputOptions).toEqual({ sourcemap: true, exports: 'named' });
  expect(cjs.dts).toMatchObject({ cjsDefault: false, tsc: { parallel: true } });
});

test('keeps explicit output and declaration settings ahead of cjsDefault', async () => {
  const { resolveUserConfig } = await import('../pack.ts');
  const [config] = await resolveUserConfig(
    {
      entry: [import.meta.filename],
      logLevel: 'silent',
      format: 'cjs',
      cjsDefault: false,
      outputOptions: { exports: 'auto' },
      dts: { cjsDefault: true },
    },
    {},
    new Set(),
  );
  expect(config.outputOptions).toEqual({ exports: 'auto' });
  expect(config.dts).toMatchObject({ cjsDefault: true });
});

test('passes the legacy export default to output callbacks without enabling declarations', async () => {
  const { resolveUserConfig } = await import('../pack.ts');
  const [config] = await resolveUserConfig(
    {
      entry: [import.meta.filename],
      logLevel: 'silent',
      format: 'cjs',
      cjsDefault: false,
      dts: false,
      outputOptions(options, format, context) {
        expect(options.exports).toBe('named');
        expect(format).toBe('cjs');
        expect(context.cjsDts).toBe(false);
        options.exports = 'default';
      },
    },
    {},
    new Set(),
  );
  expect(config.dts).toBe(false);
  assert(typeof config.outputOptions === 'function');
  const options = { exports: 'auto' as const };
  await config.outputOptions(options, 'cjs', { cjsDts: false, config });
  expect(options.exports).toBe('default');
});

test('rejects conflicting old and new options instead of changing the bundle', async () => {
  const { resolveUserConfig } = await import('../pack.ts');
  await expect(
    resolveUserConfig(
      { external: ['a'], format: { esm: { deps: { neverBundle: ['b'] } } } },
      {},
      new Set(),
    ),
  ).rejects.toThrow('deps.neverBundle');
  await expect(
    resolveUserConfig({ noExternal: ['a'], deps: { alwaysBundle: ['b'] } }, {}, new Set()),
  ).rejects.toThrow('deps.alwaysBundle');
  await expect(
    resolveUserConfig({ dts: { vue: true, tsc: { vue: false } } }, {}, new Set()),
  ).rejects.toThrow('dts.tsc.vue');
});
