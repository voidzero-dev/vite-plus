import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { types } from 'node:util';

import { ignoreInput, ignoreOutput } from '@voidzero-dev/vite-task-client';
import { onExit } from 'signal-exit';

import type { LoadUserConfigResult } from './load-user-config.ts';
import type { JsonObject, JsonValue } from './utils/json-value.ts';
import { isObjectValue, parseJsonObject } from './utils/json-value.ts';

function findTempDir(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const modules = join(dir, 'node_modules');
    if (statSync(modules, { throwIfNoEntry: false })?.isDirectory()) {
      return join(modules, '.vite-temp');
    }
    if (dirname(dir) === dir) {
      return undefined;
    }
  }
}

// Only share plain data that survives a JSON round trip without invoking user
// code. JSON duplicates repeated references, so a link to an object that
// finished its traversal is fine. Only a link back to an object still being
// visited is a cycle, which JSON.stringify cannot serialize.
function isShareable(
  value: unknown,
  visiting: Set<object>,
  verified: Set<object>,
): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && !Object.is(value, -0);
  }
  if (typeof value !== 'object' || types.isProxy(value)) {
    return false;
  }
  if (verified.has(value)) {
    return true;
  }
  if (visiting.has(value)) {
    return false;
  }
  visiting.add(value);
  try {
    const array = Array.isArray(value);
    if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) {
      return false;
    }
    const keys = Reflect.ownKeys(value);
    if (array && keys.length !== value.length + 1) {
      return false;
    }
    const shareable = keys.every((key, index) => {
      if (array && index === value.length) {
        return key === 'length';
      }
      if (typeof key !== 'string' || (array && key !== String(index))) {
        return false;
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      return (
        desc?.enumerable === true && 'value' in desc && isShareable(desc.value, visiting, verified)
      );
    });
    if (shareable) {
      verified.add(value);
    }
    return shareable;
  } finally {
    visiting.delete(value);
  }
}

// Rust calls the fallback before launching either tool, so only the parent
// writes the file and readers never see a partially published snapshot.
export function writeCheckSnapshot(
  result: LoadUserConfigResult,
  cwd: string,
  noFmt = false,
): string | undefined {
  const covered = [];
  const config: JsonObject = {};
  for (const field of ['lint', 'fmt'] as const) {
    // A skipped field has not been read, so its absence is unknown.
    if (field === 'fmt' && (noFmt || result.config.check?.fmt === false)) {
      continue;
    }
    if (Object.hasOwn(result.config, field)) {
      const value = result.config[field];
      if (!isShareable(value, new Set(), new Set())) {
        continue;
      }
      config[field] = value;
    }
    // A missing field is known too. A non-serializable one needs a fresh load.
    covered.push(field);
  }
  if (!covered.length) {
    return undefined;
  }
  const { path, dependencies } = result;
  const json = JSON.stringify({ path, cwd, dependencies, covered, config });
  for (const getDir of [() => findTempDir(cwd), tmpdir]) {
    try {
      const dir = getDir();
      if (!dir) {
        continue;
      }
      const file = join(dir, `vp-config-${randomUUID()}.json`);
      // A task running vp check should track the original config only.
      ignoreInput(file);
      ignoreOutput(file);
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, json, { flag: 'wx', mode: 0o600 });
      onExit(() => {
        try {
          rmSync(file, { force: true });
        } catch {
          // Cleanup is best effort.
        }
      });
      return file;
    } catch {
      // Try the system temp directory if the installation is read-only.
    }
  }
  return undefined;
}

export function readCheckSnapshot(
  file: string,
  path: string,
  cwd: string,
  field: 'lint' | 'fmt',
): LoadUserConfigResult | undefined {
  try {
    const data = parseJsonObject(readFileSync(file, 'utf8'));
    const { config, covered, dependencies } = data;
    if (
      data.path === path &&
      data.cwd === cwd &&
      isObjectValue(config) &&
      Array.isArray(covered) &&
      covered.includes(field) &&
      Array.isArray(dependencies) &&
      dependencies.every((dep) => typeof dep === 'string') &&
      dependencies[0] === path
    ) {
      return {
        path,
        dependencies,
        config: Object.hasOwn(config, field) ? { [field]: config[field] } : {},
      };
    }
  } catch {
    // Missing or malformed snapshots fall back to the normal config loader.
  }
  return undefined;
}
