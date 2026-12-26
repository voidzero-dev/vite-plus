import { createRequire } from 'node:module';

import type { Rolldown } from 'vite';

import { resolveRolldown } from '../resolve-rolldown.ts';

/* oxlint-disable typescript/consistent-type-imports -- The type of a whole module needs `import()`. */
export interface RolldownEntries {
  rolldown: typeof Rolldown;
  'rolldown/experimental': typeof import('vite/rolldown/experimental');
  'rolldown/filter': typeof import('vite/rolldown/filter');
  'rolldown/utils': typeof import('vite/rolldown/utils');
}
/* oxlint-enable typescript/consistent-type-imports */

/**
 * Load an entry of the Rolldown that the active `vite` uses. The load is
 * synchronous, because a top-level `await` would break
 * `require('vite-plus/pack')`.
 */
export function loadRolldown<T extends keyof RolldownEntries>(entry: T): RolldownEntries[T] {
  // oxlint-disable-next-line typescript/no-unsafe-return -- `require` returns `any`.
  return createRequire(import.meta.url)(resolveRolldown(entry, import.meta.url));
}
