import { ENV } from 'varlock/env';
import { expect, test } from 'vite-plus/test';

test('reads the URL of the site', () => {
  expect(ENV.VITE_SITE_URL).toBe('https://web.example.com');
});
