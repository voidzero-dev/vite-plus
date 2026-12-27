import { mock } from 'node:test';

mock.module('./message.ts', { namedExports: { message: 'from the mock' } });
mock.module('node:os', { namedExports: { hostname: () => 'mock-host' } });

const { message } = await import('./message.ts');
const { hostname } = await import('node:os');
console.log(message);
console.log(hostname());
