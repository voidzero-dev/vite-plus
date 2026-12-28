const ready = Buffer.from('dev-server:ready').toString('base64url');

export default {
  optimizeDeps: { noDiscovery: true },
  server: { port: 0 },
  plugins: [
    {
      name: 'ready-milestone',
      configureServer({ httpServer }) {
        httpServer.once('listening', () => {
          process.stdout.write(`\x1b]2;vt-pty-terminal-test:${'0'.repeat(32)}:${ready}\x1b\\`);
        });
      },
    },
  ],
};
