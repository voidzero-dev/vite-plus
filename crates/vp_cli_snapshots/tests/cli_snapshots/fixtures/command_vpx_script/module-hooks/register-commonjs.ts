import { register } from 'node:module';

register('./commonjs-hooks.cts', import.meta.url);
register('./import-commonjs-hooks.mjs', import.meta.url);

for (const name of ['commonjs', 'imported']) {
  const { message } = await import(name);
  console.log(`${name}:`, message);
}
