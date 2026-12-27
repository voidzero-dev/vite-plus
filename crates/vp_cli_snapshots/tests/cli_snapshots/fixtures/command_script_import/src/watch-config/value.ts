import { isMainThread } from 'node:worker_threads';

export const thread: string = isMainThread ? 'main thread' : 'worker';
