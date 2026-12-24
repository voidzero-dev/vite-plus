import { describe, expect, test } from 'vitest';

import { fetchDiscountedPrice } from './async-pricing';
import { discountedPrice, formatQuote } from './pricing';
import { clampPercent, percentLabel } from './strict';
import { telemetrySpy } from '../test/telemetry';

describe('pricing', () => {
  test.sequential('applies a discount and rejects bad input with an error', () => {
    expect(discountedPrice(2000, 25)).toBeWithinRange(1490, 1510);
    expect(() => formatQuote({ subtotal: -1, discountRate: 0 })).toThrow('invalid pricing input');
  });

  test('resolves discounted price inside a promise chain', () => {
    return Promise.resolve('tick').then(() => {
      expect(fetchDiscountedPrice(2000, 25)).resolves.toBe(1500);
    });
  });

  test('keeps startup telemetry history from setup', () => {
    expect(telemetrySpy).toHaveBeenCalledWith('app-boot');
  });

  test('clamps and labels percentages within bounds', () => {
    expect(clampPercent(-5)).toBe(0);
    expect(clampPercent(50)).toBe(50);
    expect(clampPercent(150)).toBe(100);
    expect(percentLabel(120)).toBe('100%');
  });
});
