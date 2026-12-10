import { writeFileSync } from 'node:fs';

import { defineConfig } from 'vite-plus';

writeFileSync('vite-argv.json', JSON.stringify(process.argv.slice(2)));

function markServerReady(kind: 'dev' | 'preview') {
  // Defer the milestone one event-loop turn so Vite can register its keyboard shortcuts.
  setImmediate(() => {
    const milestone = Buffer.from(`${kind}-server:ready`).toString('base64url');
    process.stdout.write(`\x1b]2;vt-pty-terminal-test:${'0'.repeat(32)}:${milestone}\x1b\\`);
  });
}

export default defineConfig({
  clearScreen: false,
  optimizeDeps: { noDiscovery: true },
  server: { host: '127.0.0.1', port: 0 },
  preview: { port: 0 },
  plugins: [
    {
      name: 'server-ready-milestone',
      configureServer(server) {
        server.httpServer?.once('listening', () => markServerReady('dev'));
      },
      configurePreviewServer(server) {
        server.httpServer.once('listening', () => markServerReady('preview'));
      },
    },
  ],
});
