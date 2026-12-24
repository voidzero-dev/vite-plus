import '@testing-library/jest-dom/vitest';
import { expect } from 'vitest';

import { telemetrySpy } from './telemetry';

expect.extend({
  toBeWithinRange(received: number, floor: number, ceiling: number) {
    const pass = received >= floor && received <= ceiling;
    return {
      pass,
      message: () => `expected ${received} to be within ${floor}..${ceiling}`,
    };
  },
});

telemetrySpy('app-boot');
