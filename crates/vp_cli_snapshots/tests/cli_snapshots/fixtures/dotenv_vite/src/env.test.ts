import { expect, test } from 'vite-plus/test';

test('reads the value that varlock resolved', () => {
  expect(process.env.STRIPE_SECRET_KEY).toBe('sk_test_1234567890abcdef');
});
