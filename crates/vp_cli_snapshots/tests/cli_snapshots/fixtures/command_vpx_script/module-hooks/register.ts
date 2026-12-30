import { register } from 'node:module';

register('./hooks.mjs', import.meta.url);

const { message } = await import('./message.ts');
console.log(message);
