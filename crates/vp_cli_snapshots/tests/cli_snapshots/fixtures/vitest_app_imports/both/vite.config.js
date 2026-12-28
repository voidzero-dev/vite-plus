import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { defineConfig } from 'vite-plus';

/** Opens the page in Chromium, prints its first log or error, and stops the server. */
function printPageResult(server) {
  // Vitest also loads this config, with an in-memory server.
  server.httpServer?.once('listening', () => {
    // Let Vite print its startup banner after server.listen() resolves.
    setImmediate(async () => {
      const playwright = JSON.parse(readFileSync('playwright.json', 'utf8'));
      const { chromium } = createRequire(import.meta.url)(playwright);
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        const result = new Promise((resolve) => {
          page.on('pageerror', (error) => resolve(`Page error: ${error.message.split('\n', 1)[0]}`));
          page.on('console', (message) => {
            if (message.type() === 'log') {
              resolve(`Page log: ${message.text()}`);
            }
          });
        });
        await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
        console.log(await result);
      } finally {
        await browser.close();
        await server.close();
      }
    });
  });
}

export default defineConfig({
  server: { host: '127.0.0.1', port: 0 },
  preview: { host: '127.0.0.1', port: 0 },
  plugins: [
    {
      name: 'suppress-optimizer-progress-logs',
      configResolved(config) {
        // "[optimizer]" progress lines fire on a 1s timer, so they only
        // appear on slow cold-cache runs.
        const info = config.logger.info;
        config.logger.info = (message, options) => {
          if (!message.includes('[optimizer]')) {
            info(message, options);
          }
        };
      },
    },
    {
      name: 'print-page-result',
      configureServer: printPageResult,
      configurePreviewServer: printPageResult,
    },
  ],
});
