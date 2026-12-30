// Child processes and workers inherit the loader through `process.execArgv`.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

const child = fork(new URL('./child.ts', import.meta.url));
const [fromChild] = await once(child, 'message');
console.log('fork:', fromChild);

const worker = new Worker(new URL('./worker.ts', import.meta.url));
const [fromWorker] = await once(worker, 'message');
console.log('worker:', fromWorker);
await worker.terminate();

// The local vpx runs this script in its own process, which has no Node.js options for the loader,
// so the options of a worker need more care once NODE_OPTIONS has changed.
process.env.NODE_OPTIONS = '--throw-deprecation';
const later = new Worker(new URL('./worker.ts', import.meta.url));
const [fromLater] = await once(later, 'message');
console.log('worker after NODE_OPTIONS changed:', fromLater);
await later.terminate();
