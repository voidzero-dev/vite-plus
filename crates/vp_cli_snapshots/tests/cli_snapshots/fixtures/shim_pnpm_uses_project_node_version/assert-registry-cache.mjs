import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

async function registryRequestCount() {
  const response = await fetch(`${process.env.VP_PM_REGISTRY}/-/vp-test/requests`);
  const { requests } = await response.json();
  return requests;
}

const manager = process.argv[2];
const before = await registryRequestCount();
const actual = execFileSync(manager, ['--version'], { encoding: 'utf8' });
const after = await registryRequestCount();
if (before !== after) throw new Error(`${manager} contacted the registry despite its fresh cache`);
if (manager === 'bun') {
  const expected = readFileSync(`${process.env.VP_HOME}/bun-fallback-version`, 'utf8');
  if (actual !== expected) throw new Error(`expected ${expected.trim()}, got ${actual.trim()}`);
  console.log('default bun@latest matches the unconfigured fallback');
}
