import { register } from 'node:module';

register('./redirect-hooks.js', import.meta.url);

const { message } = await import('client' as string);
console.log(message);
