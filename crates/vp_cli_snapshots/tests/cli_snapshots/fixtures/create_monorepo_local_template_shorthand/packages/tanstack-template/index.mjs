import { mkdirSync, writeFileSync } from 'node:fs';

const [name, dependency] = process.argv.slice(2);

mkdirSync(name);
writeFileSync(
  `${name}/package.json`,
  JSON.stringify({
    name,
    dependencies: { [dependency]: 'file:../tanstack-template' },
  }),
);
