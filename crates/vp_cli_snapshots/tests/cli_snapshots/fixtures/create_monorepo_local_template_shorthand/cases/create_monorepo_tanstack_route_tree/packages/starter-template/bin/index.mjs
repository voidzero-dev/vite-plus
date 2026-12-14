import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('web');
writeFileSync(
  'web/package.json',
  JSON.stringify({
    name: 'web',
    dependencies: { '@tanstack/react-start': 'file:../starter-template' },
  }),
);
