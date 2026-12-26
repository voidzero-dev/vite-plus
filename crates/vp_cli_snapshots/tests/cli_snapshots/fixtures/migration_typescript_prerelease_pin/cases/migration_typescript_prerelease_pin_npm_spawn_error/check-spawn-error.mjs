import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// Check the original spawn error without snapshotting Node's platform-specific stack trace.
const result = spawnSync('vp', ['migrate', '--no-interactive', '--no-hooks'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
});
assert.equal(result.status, 1);
assert.match(result.stderr, /missing-vp.*ENOENT/);
