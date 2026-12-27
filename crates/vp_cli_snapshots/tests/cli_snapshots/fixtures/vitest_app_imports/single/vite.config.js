import { defineConfig } from 'vite-plus';

export default defineConfig({
  // The dependency scan would report the missing import too, at a random time.
  optimizeDeps: { noDiscovery: true },
  server: { host: '127.0.0.1', port: 0 },
  build: { rolldownOptions: { output: { entryFileNames: 'main.js' } } },
  plugins: [
    {
      name: 'print-dev-import',
      configureServer(server) {
        // Vitest also loads this config, with an in-memory server.
        server.httpServer?.once('listening', () => {
          // Let Vite print its startup banner after server.listen() resolves.
          setImmediate(async () => {
            try {
              const { code } = await server.transformRequest('/src/main.js');
              console.log(code.split('\n', 1)[0]);
            } catch (error) {
              console.log(error.message);
            } finally {
              await server.close();
            }
          });
        });
      },
    },
  ],
});
