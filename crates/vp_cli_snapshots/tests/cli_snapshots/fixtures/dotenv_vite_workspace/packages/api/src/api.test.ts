import { ENV } from 'varlock/env';
import { expect, test } from 'vite-plus/test';

test('reads the port of the API', () => {
  expect(ENV.API_PORT).toBe(4000);
});
