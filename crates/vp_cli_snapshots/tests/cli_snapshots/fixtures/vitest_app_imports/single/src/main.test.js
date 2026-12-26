import { expect, test } from 'vitest';

test('uses the Vitest of Vite+', () => {
  expect(expect.extend).toBeTypeOf('function');
});
