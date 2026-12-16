import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const dir = process.env.VP_CONFIG_SNAPSHOT_DIR;
assert.equal(dirname(dir), resolve('node_modules/.vite-temp'));
assert.ok(readdirSync(dir).some((file) => file.endsWith('.static.json')));
