import { helper } from './esm-helper';
import { from } from './esm/index.mjs';

console.log('./esm/index.mjs ->', from);
console.log('esm-only ->', helper);
console.log('main module ->', require.main === module);
