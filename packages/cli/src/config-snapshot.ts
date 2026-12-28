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

type ToolField = 'lint' | 'fmt';

/** A config that `vp check` evaluated for its tools. */
export interface SharedConfig {
  result: LoadUserConfigResult;
  /** The fields that were read. The absence of another one in the result is unknown. */
  fields: ReadonlyArray<ToolField>;
}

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

// Only share plain data that survives a JSON round trip without invoking user code.
function isShareable(
  value: unknown,
  allowUndefined: boolean,
  visiting = new Set<object>(),
  verified = new Set<object>(),
): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && !Object.is(value, -0);
  }
  if (typeof value !== 'object' || types.isProxy(value) || visiting.has(value)) {
    return false;
  }
  if (verified.has(value)) {
    return true;
  }
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) {
    return false;
  }
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) {
    return false;
  }
  visiting.add(value);
  const shareable = keys.every((key, index) => {
    if (array && index === value.length) {
      return key === 'length';
    }
    if (typeof key !== 'string' || (array && key !== String(index))) {
      return false;
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc?.enumerable !== true || !('value' in desc)) {
      return false;
    }
    return !array && desc.value === undefined
      ? allowUndefined
      : isShareable(desc.value, allowUndefined, visiting, verified);
  });
  visiting.delete(value);
  if (shareable) {
    verified.add(value);
  }
  return shareable;
}

/**
 * Returns the entry of a config in the snapshot, or nothing if no field can be shared. Call
 * this right after the evaluation, because other code can still change objects of the config.
 */
export function serializeConfig({ result, fields }: SharedConfig): string | undefined {
  const covered = [];
  const config: JsonObject = {};
  for (const field of fields) {
    if (Object.hasOwn(result.config, field)) {
      const value = result.config[field];
      // Oxfmt ignores an undefined option, and JSON drops it. For Oxlint, an undefined rule
      // still turns off the default that `vp` adds for it.
      if (!isShareable(value, field === 'fmt')) {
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
  return JSON.stringify({
    path: result.path,
    dependencies: result.dependencies,
    covered,
    config,
  });
}

// Only the parent writes the file, before it starts the tool that reads it, so readers
// never see a partially published snapshot.
export function writeCheckSnapshot(
  entries: ReadonlyArray<string>,
  cwd: string,
): string | undefined {
  const json = `{"cwd":${JSON.stringify(cwd)},"configs":[${entries.join()}]}`;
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
  field: ToolField,
): LoadUserConfigResult | undefined {
  try {
    const data = parseJsonObject(readFileSync(file, 'utf8'));
    if (data.cwd !== cwd || !Array.isArray(data.configs)) {
      return undefined;
    }
    const entry = data.configs.filter(isObjectValue).find((item) => item.path === path);
    const { config, covered, dependencies } = entry ?? {};
    if (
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
