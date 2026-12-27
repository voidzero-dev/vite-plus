import { register } from 'node:module';

register('./format-hooks.mjs', import.meta.url);

const { format } = await import('./format.ts');
console.log('format of ./format.ts for a hook ->', format);
