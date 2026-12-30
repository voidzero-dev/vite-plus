import { mock } from 'node:test';

const file = mock.module('./message.ts', { namedExports: { message: 'from the mock' } });
mock.module('node:os', { namedExports: { hostname: () => 'mock-host' } });

const { message } = await import('./message.ts');
const { hostname } = await import('node:os');
console.log(message);
console.log(hostname());

file.restore();
console.log((await import('./message.ts')).message);
