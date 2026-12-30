import { writeFileSync } from 'node:fs';

writeFileSync('slow.started', '');
setTimeout(() => {}, 60_000);
