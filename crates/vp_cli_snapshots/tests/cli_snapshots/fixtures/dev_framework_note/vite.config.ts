import { writeFileSync } from 'node:fs';

writeFileSync('vite-argv.json', JSON.stringify(process.argv.slice(2)));

export default {
  optimizeDeps: { noDiscovery: true },
  server: { host: '127.0.0.1', port: 0 },
  plugins: [
    {
      name: 'server-ready-milestone',
      configureServer(server) {
        server.httpServer.once('listening', () => {
          // Wait for Vite to print its banner and register the quit shortcut.
          setImmediate(() => {
            const name = Buffer.from('dev-server:ready').toString('base64url');
            process.stdout.write(`\x1b]2;vt-pty-terminal-test:${'0'.repeat(32)}:${name}\x1b\\`);
          });
        });
      },
    },
  ],
};
