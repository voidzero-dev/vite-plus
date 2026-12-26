import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [, , expected, versionSpec] = process.argv;
const file = join(process.env.VP_HOME, 'packages', 'vp-test-echo.json');
const metadata = JSON.parse(readFileSync(file, 'utf8'));
assert.equal(metadata.version, '1.0.0');
assert.equal(metadata.versionSpec, versionSpec);
assert.ok(metadata.installId);

// Snapshots redact the UUID, so compare it directly between commands.
if (expected !== 'initial') {
  const previous = readFileSync('last-install-id', 'utf8');
  assert.equal(metadata.installId === previous ? 'reused' : 'replaced', expected);
}
writeFileSync('last-install-id', metadata.installId);
