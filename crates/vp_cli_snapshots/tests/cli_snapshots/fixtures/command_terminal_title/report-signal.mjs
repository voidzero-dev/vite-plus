import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// Coverage tools save their report in such a callback.
const { onExit } = createRequire(import.meta.resolve('vite-plus'))('signal-exit');
onExit((_code, signal) => {
  if (signal) {
    appendFileSync(new URL('signals.log', import.meta.url), `${signal}\n`);
  }
});
