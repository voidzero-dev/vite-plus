import { describe, expect, it } from 'vitest';

import { formatBadge, summarizeBadges } from './index';

describe('badges', () => {
  it('formats ok and warn badges', () => {
    expect(formatBadge('build', 'ok')).toContain('[OK] build');
    expect(formatBadge('lint', 'warn')).toContain('[WARN] lint');
  });

  it('summarizes multiple badges', () => {
    const summary = summarizeBadges([
      { label: 'build', level: 'ok' },
      { label: 'types', level: 'warn' },
    ]);
    expect(summary).toBe(`${formatBadge('build', 'ok')} | ${formatBadge('types', 'warn')}`);
  });

  it('throws on a blank label', () => {
    expect(() => formatBadge('   ', 'ok')).toThrow('label is required');
  });
});
