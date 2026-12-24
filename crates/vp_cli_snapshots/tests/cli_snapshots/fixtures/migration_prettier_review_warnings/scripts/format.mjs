import { format } from 'prettier';

console.log(await format('export {}', { parser: 'babel' }));
