import * as vite from 'vite';
import * as vp from 'vite-plus';
import { expect, test } from 'vite-plus/test';

test('vite-plus exports the APIs of the overriding Vite', async () => {
  expect(vp.version).toBe('8.4.6');
  expect(vp.createServer).toBe(vite.createServer);
  const server = await vp.createServer({
    configFile: false,
    server: { middlewareMode: true, ws: false },
  });
  try {
    expect(vite.isRunnableDevEnvironment(server.environments.ssr)).toBe(true);
    expect(vp.isRunnableDevEnvironment(server.environments.ssr)).toBe(true);
  } finally {
    await server.close();
  }
});
