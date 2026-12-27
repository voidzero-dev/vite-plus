import { describe, expect, it, vi } from 'vitest';

import { describeRolldownMismatch } from '../pack-rolldown-range.ts';

vi.mock('tsdown/package.json', () => ({
  default: { version: '0.23.11', dependencies: { rolldown: '~1.5.1' } },
}));

describe('describeRolldownMismatch', () => {
  it.each(['1.5.1', '1.5.9', '1.5.2-beta.1', '1.5.1+commit.d556f22b'])(
    'accepts Rolldown %s of an upstream Vite',
    (version) => {
      expect(describeRolldownMismatch({ name: 'vite', version: '8.4.5' }, version)).toBeUndefined();
    },
  );

  it.each(['1.4.0', '1.6.0', '1.6.0+commit.d556f22b'])('names Rolldown %s', (version) => {
    expect(describeRolldownMismatch({ name: 'vite', version: '8.4.6' }, version)).toBe(
      `The bundled tsdown v0.23.11 supports Rolldown ~1.5.1, but vite@8.4.6 uses Rolldown v${version}.`,
    );
  });

  it('trusts the Rolldown of core', () => {
    const core = { name: '@voidzero-dev/vite-plus-core', version: '8.5.0' };
    expect(describeRolldownMismatch(core, '1.6.0')).toBeUndefined();
  });
});
