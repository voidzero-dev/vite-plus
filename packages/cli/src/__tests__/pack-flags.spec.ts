import type { InlineConfig } from 'vite/pack';
import { describe, expect, it } from 'vitest';

import type { CliFlags } from '../pack-flags.js';
import { camelizeFlags, mergeFlags } from '../pack-flags.js';

describe('camelizeFlags', () => {
  it('camel-cases nested option names', () => {
    const flags = {
      deps: { 'never-bundle': 'cli-ext' },
      exports: { 'dev-exports': 'source' },
      format: { esm: { 'out-dir': 'dist/esm' } },
    } satisfies CliFlags;
    camelizeFlags(flags);
    expect(flags).toEqual({
      deps: { neverBundle: 'cli-ext' },
      exports: { devExports: 'source' },
      format: { esm: { outDir: 'dist/esm' } },
    });
  });

  it('keeps user-defined keys as written', () => {
    const flags = {
      env: { 'MY-VAR': 'a', 'my-var': 'b' },
      define: { 'import.meta.some-flag': 'true' },
      entry: { 'cli-entry': 'src/cli.ts' },
    } satisfies CliFlags;
    camelizeFlags(flags);
    expect(flags).toEqual({
      env: { 'MY-VAR': 'a', 'my-var': 'b' },
      define: { 'import.meta.some-flag': 'true' },
      entry: { 'cli-entry': 'src/cli.ts' },
    });
  });

  it('keeps a camel-cased key that is already set', () => {
    const flags = { deps: { neverBundle: 'a', 'never-bundle': 'b' } } satisfies CliFlags;
    camelizeFlags(flags);
    expect(flags).toEqual({ deps: { neverBundle: 'a' } });
  });
});

describe('mergeFlags', () => {
  const format = {
    esm: { entry: ['src/main.ts'] },
    cjs: { entry: ['src/legacy.ts'] },
  };

  it('deep merges nested flags into the config objects', () => {
    expect(mergeFlags({ env: { FROM_CONFIG: 'config' } }, { env: { FROM_CLI: 'cli' } })).toEqual({
      env: { FROM_CONFIG: 'config', FROM_CLI: 'cli' },
    });
  });

  it('keeps the overrides of the formats that --format selects', () => {
    // `vp pack --format esm`
    expect(mergeFlags({ format }, { format: 'esm' })).toEqual({
      format: { esm: { entry: ['src/main.ts'] } },
    });
  });

  it('matches format aliases and comma-separated values', () => {
    // cac parses `vp pack --format es,commonjs --format iife` into raw strings,
    // which the `Format` type does not cover.
    const flags: InlineConfig = JSON.parse('{ "format": ["es,commonjs", "iife"] }');
    expect(mergeFlags({ format }, flags)).toEqual({
      format: {
        es: { entry: ['src/main.ts'] },
        commonjs: { entry: ['src/legacy.ts'] },
        iife: {},
      },
    });
  });

  it('lets flags take precedence over the settings of a selected format', () => {
    const config: InlineConfig = {
      format: {
        esm: { entry: ['src/main.ts'], outDir: 'dist/esm', env: { FROM_FORMAT: 'format' } },
      },
    };
    // `vp pack src/cli.ts --format esm --out-dir staging --env.FROM_CLI=cli`
    const flags: InlineConfig = {
      entry: ['src/cli.ts'],
      format: 'esm',
      outDir: 'staging',
      env: { FROM_CLI: 'cli' },
    };
    expect(mergeFlags(config, flags).format).toEqual({
      esm: {
        entry: ['src/cli.ts'],
        outDir: 'staging',
        env: { FROM_FORMAT: 'format', FROM_CLI: 'cli' },
      },
    });
  });

  it('lets flags take precedence over the settings of every format without --format', () => {
    const config: InlineConfig = {
      format: { esm: { outDir: 'dist/esm' }, cjs: { outDir: 'dist/cjs' } },
    };
    // `vp pack --out-dir staging`
    expect(mergeFlags(config, { outDir: 'staging' })).toEqual({
      outDir: 'staging',
      format: { esm: { outDir: 'staging' }, cjs: { outDir: 'staging' } },
    });
  });

  it('replaces a format string or array', () => {
    expect(mergeFlags({ format: ['esm', 'cjs'] }, { format: 'iife' })).toEqual({ format: 'iife' });
  });
});
