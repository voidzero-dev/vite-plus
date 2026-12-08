import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect, it } from 'vitest';

import { fmt } from '../resolve-fmt.ts';
import { lint } from '../resolve-lint.ts';

const cliRequire = createRequire(import.meta.url);

it.each([
  { name: 'oxlint', resolve: lint },
  { name: 'oxfmt', resolve: fmt },
])('uses the CLI dependency when the project also installs $name', async ({ name, resolve }) => {
  const cwd = process.cwd();
  const project = mkdtempSync(join(tmpdir(), 'vp-resolve-oxc-'));
  try {
    const local = join(project, 'node_modules', name);
    mkdirSync(join(local, 'dist'), { recursive: true });
    mkdirSync(join(local, 'bin'));
    writeFileSync(join(local, 'package.json'), JSON.stringify({ name, main: 'dist/index.js' }));
    writeFileSync(join(local, 'dist', 'index.js'), '');
    writeFileSync(join(local, 'bin', name), '');
    process.chdir(project);

    const { binPath } = await resolve();
    const cliPackage = cliRequire.resolve(`${name}/package.json`);
    expect(binPath).toBe(join(dirname(cliPackage), 'bin', name));
    expect(existsSync(binPath)).toBe(true);
  } finally {
    process.chdir(cwd);
    rmSync(project, { recursive: true, force: true });
  }
});
