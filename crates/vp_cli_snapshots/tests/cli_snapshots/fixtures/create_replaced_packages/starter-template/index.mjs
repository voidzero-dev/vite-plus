import { readFileSync, rmSync, writeFileSync } from 'node:fs';

// Delete and create each file, as `create-vite --overwrite` and `fs.cpSync` do.
for (const name of ['web', 'ui']) {
  const file = `${name}/package.json`;
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  rmSync(file);
  writeFileSync(file, `${JSON.stringify({ ...pkg, description: 'generated' }, null, 2)}\n`);
}
