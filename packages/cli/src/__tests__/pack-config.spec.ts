import type { InlineConfig, UserConfigFnContext } from 'vite/pack';
import { describe, expect, it } from 'vitest';

import { resolvePackFunction } from '../pack-config.ts';

const notCalled = () => Promise.reject(new Error('not called'));
const context: UserConfigFnContext = { ci: false, watch: { restart: notCalled, close: notCalled } };

describe('resolvePackFunction', () => {
  it('calls a config function with the flags and the context', async () => {
    const flags: InlineConfig = { watch: true };
    const calls: Array<[InlineConfig, UserConfigFnContext]> = [];

    const configs = await resolvePackFunction(
      (inlineConfig: InlineConfig, fnContext: UserConfigFnContext) => {
        calls.push([inlineConfig, fnContext]);
        return { minify: !inlineConfig.watch };
      },
      flags,
      context,
    );

    expect(configs).toEqual([{ minify: false }]);
    expect(calls).toEqual([[flags, context]]);
  });

  it('builds the default config when an async config function returns no config', async () => {
    await expect(resolvePackFunction(async () => [], {}, context)).resolves.toEqual([{}]);
  });
});
