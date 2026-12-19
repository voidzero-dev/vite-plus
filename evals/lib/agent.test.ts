import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isMigrateCommand, mentionsMigrate } from './agent.ts';

// Denied in `manual` (and excluded when help flags are present for `tool` logging).
const BLOCKED_COMMANDS: ReadonlyArray<string> = [
  'vp migrate',
  'vp migrate --no-interactive',
  'vp migrate --help',
  'vp migrate -h',
  './node_modules/.bin/vp migrate',
  '/abs/project/node_modules/.bin/vp migrate --full',
  'npx vp migrate',
  'npx --yes --package=vite-plus vp migrate --no-interactive',
  'pnpm exec vp migrate',
  'pnpm --filter web exec vp migrate',
  'npm exec --package=vite-plus -- vp migrate',
  'npm exec -p vite-plus -- vp migrate',
  'bunx vite-plus migrate',
  'yarn dlx vite-plus migrate',
  'vp -C packages/app migrate --no-interactive',
  'vp --cwd packages/app migrate',
  'FOO=1 vp migrate',
  'env FOO=1 vp migrate',
  'timeout 500 npx --yes --package=vite-plus vp migrate --no-interactive',
  'sh -c "vp migrate --no-interactive"',
  "bash -c 'vp migrate'",
  'eval "vp migrate"',
  'node node_modules/vite-plus/dist/migration/bin.js',
  'node ./node_modules/vite-plus/bin/vp migrate --no-interactive',
  'node /tmp/pkg/bin/vp migrate',
];

// Never denied by the hook in `manual` (Seatbelt separately blocks reads of dist/migration/).
const ALLOWED_COMMANDS: ReadonlyArray<string> = [
  'vp lint src',
  'vp test run',
  'vp run migrate',
  'npm run migrate',
  'npm run migrate:db',
  'pnpm --filter web run migrate',
  'npx prisma migrate dev',
  'vp dlx tsdown-migrate --yes',
  'npx tsdown-migrate',
  'grep -rn "vp migrate" node_modules/vite-plus/docs/',
  'rg vp migrate docs',
  'cat node_modules/vite-plus/docs/guide/migrate.md',
  'ls node_modules/vite-plus/dist/migration',
  'git commit -qm "chore: migrate to Vite+"',
  'vp lint src && git commit -qm "chore: migrate to Vite+"',
  'npx vp lint 2>&1; git commit -qm "chore: migrate to Vite+"',
  'echo vp migrate',
  '# vp migrate in a comment\necho done',
];

void test('mentionsMigrate catches real and wrapped `vp migrate` runs, including help', () => {
  for (const command of BLOCKED_COMMANDS) {
    assert.equal(mentionsMigrate(command), true, `should block: ${command}`);
  }
});

void test('mentionsMigrate allows non-migration commands that merely contain the words', () => {
  for (const command of ALLOWED_COMMANDS) {
    assert.equal(mentionsMigrate(command), false, `should allow: ${command}`);
  }
});

void test('isMigrateCommand excludes help and flag-only segments', () => {
  assert.equal(isMigrateCommand('vp migrate --help'), false);
  assert.equal(isMigrateCommand('vp migrate -h'), false);
  assert.equal(isMigrateCommand('npx --package=vite-plus vp migrate --help'), false);
  assert.equal(isMigrateCommand('vp --help migrate'), false);
  assert.equal(isMigrateCommand('vp lint && vp migrate --no-interactive'), true);
});
