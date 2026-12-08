import { describe, expect, it } from 'vitest';

import type { CliFlags } from '../pack-flags.js';
import { camelizeFlags } from '../pack-flags.js';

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
