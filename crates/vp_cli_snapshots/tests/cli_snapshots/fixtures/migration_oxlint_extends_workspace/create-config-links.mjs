import { symlinkSync } from 'node:fs';

// The migration keeps a config that a project file names, so the name is an argument.
const config = process.argv[2];

if (process.argv.includes('--owner-alias')) {
  symlinkSync(`../../${config}`, 'packages/a/alias.json', 'file');
  process.exit(0);
}

for (const name of ['a', 'b']) {
  symlinkSync('../../shared/lint.json', `packages/${name}/${config}`, 'file');
  if (process.argv.includes('--with-base')) {
    symlinkSync('../../shared/base.json', `packages/${name}/base.json`, 'file');
  }
}
