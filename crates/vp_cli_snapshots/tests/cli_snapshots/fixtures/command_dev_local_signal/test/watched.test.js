import { expect, test } from 'vite-plus/test';

import { watched } from '../src/watched.js';

test('runs once and then waits for changes', () => {
  expect(watched).toBe(true);
});
