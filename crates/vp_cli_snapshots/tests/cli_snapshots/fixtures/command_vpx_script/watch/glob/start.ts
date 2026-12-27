import { port } from './settings.ts';

const routes = import.meta.glob('./generated/*.ts');
console.log(`routes: ${Object.keys(routes).length} on port ${port};`);
