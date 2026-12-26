import { from as alias } from '@lib/alias';

import { from as compiled } from './compiled.js';
import { from as source } from './lib.js';

console.log('./lib.js ->', source);
console.log('./compiled.js ->', compiled);
console.log('@lib/alias ->', alias);
