import { Linter } from 'eslint';
import { format } from 'prettier';

console.log(await format('const a = 1', { parser: 'babel' }));
console.log(new Linter().verify('const a = 1', {}));
