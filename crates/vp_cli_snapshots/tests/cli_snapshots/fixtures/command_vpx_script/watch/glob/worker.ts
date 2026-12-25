// Loads the glob through require() in a worker thread.
import { createRequire } from 'node:module';
import { isMainThread, Worker } from 'node:worker_threads';

if (isMainThread) {
  new Worker(new URL(import.meta.url));
} else {
  createRequire(import.meta.url)('./main.ts');
}
