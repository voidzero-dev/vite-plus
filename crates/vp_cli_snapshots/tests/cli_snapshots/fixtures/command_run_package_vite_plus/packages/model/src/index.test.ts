import { expect, test } from 'vite-plus/test';

import { greet } from './index.ts';

test('greet', () => {
  expect(greet('Vite+').message).toBe('Hello, Vite+');
});
