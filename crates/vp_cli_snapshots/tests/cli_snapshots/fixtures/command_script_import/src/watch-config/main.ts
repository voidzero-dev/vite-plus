// Loads a Vite config: in this thread, or with the argument `worker` in a worker thread only.
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, Worker } from 'node:worker_threads';

if (isMainThread && process.argv[2] === 'worker') {
  new Worker(new URL(import.meta.url));
} else {
  const { loadConfigFromFile } = await import('vite-plus');
  const { thread } = await import('./value.ts');
  const configFile = fileURLToPath(new URL('./vite.config.ts', import.meta.url));
  const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, configFile);
  console.log(`${thread} ran ${basename(loaded?.config.define?.file)}`);
}
