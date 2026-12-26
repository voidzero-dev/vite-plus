import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
delete pkg.packageManager;
pkg.devEngines = { packageManager: { name: 'pnpm', version: '^12.0.0' } };
const manifest = JSON.stringify(pkg, null, 2) + '\n';
writeFileSync('package.json', manifest);
const lockfile = readFileSync('pnpm-lock.yaml', 'utf8');

// Use the current Node executable so only package-manager provisioning is under test.
const cli = fileURLToPath(import.meta.resolve('vite-plus/bin'));
execFileSync(
  process.execPath,
  [cli, 'migrate', '--no-interactive', '--no-hooks', '--no-agent', '--no-editor'],
  { env: { ...process.env, VP_ENV_FORBIDDEN: '1' }, stdio: 'inherit' },
);

assert.equal(readFileSync('package.json', 'utf8'), manifest);
assert.equal(readFileSync('pnpm-lock.yaml', 'utf8'), lockfile);
