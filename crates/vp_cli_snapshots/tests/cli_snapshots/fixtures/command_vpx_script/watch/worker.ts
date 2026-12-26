// Imports dep.ts in a worker thread only.
import { isMainThread, Worker } from 'node:worker_threads';

if (isMainThread) {
  new Worker(new URL(import.meta.url));
} else {
  const { value } = await import('./dep.ts');
  console.log('worker', value);
}
