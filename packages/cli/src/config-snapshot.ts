import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { types } from 'node:util';

import type { ConfigEnv, UserConfig } from './index.ts';
import type { LoadUserConfigResult } from './load-user-config.ts';
import { configNodeEnv } from './utils/config-node-env.ts';
import { isObjectValue, parseJsonObject } from './utils/json-value.ts';

const sharedFields = ['check', 'fmt', 'lint'] as const;
let ownedFile: string | undefined;

export function startConfigSnapshot() {
  if (process.env.VP_CONFIG_SNAPSHOT_FILE) {
    return undefined;
  }
  const dir = mkdtempSync(join(tmpdir(), 'vp-config-'));
  ownedFile = join(dir, 'snapshot.json');
  process.env.VP_CONFIG_SNAPSHOT_FILE = ownedFile;
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  return (error: Error | null, json: string) => {
    if (error) {
      throw error;
    }
    const { configFile, ...config } = parseJsonObject(json);
    if (typeof configFile === 'string') {
      publishConfigSnapshot(
        dirname(configFile),
        { path: configFile, dependencies: [configFile], config },
        undefined,
        configNodeEnv(),
      );
    }
  };
}

// Only share plain data that survives a JSON round trip without invoking user code.
function isShareable(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && !Object.is(value, -0);
  }
  if (typeof value !== 'object' || types.isProxy(value) || seen.has(value)) {
    return false;
  }
  seen.add(value);
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) {
    return false;
  }
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) {
    return false;
  }
  return keys.every((key, index) => {
    if (array && index === value.length) {
      return key === 'length';
    }
    if (typeof key !== 'string' || (array && key !== String(index))) {
      return false;
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    return desc?.enumerable === true && 'value' in desc && isShareable(desc.value, seen);
  });
}

export function snapshotFields(fields: ReadonlyArray<keyof UserConfig>): Array<keyof UserConfig> {
  return ownedFile ? [...new Set([...fields, ...sharedFields])] : [...fields];
}

function configEnvKey(env?: ConfigEnv): string | undefined {
  return env && JSON.stringify([env.command, env.mode, env.isSsrBuild, env.isPreview]);
}

interface Snapshot extends LoadUserConfigResult {
  cwd: string;
  processCwd: string;
  nodeEnv?: string;
  configEnv?: string;
  covered: Array<keyof UserConfig>;
}

export function publishConfigSnapshot(
  cwd: string,
  loaded: LoadUserConfigResult,
  env?: ConfigEnv,
  nodeEnv = process.env.NODE_ENV,
): void {
  if (!ownedFile || types.isProxy(loaded.config)) {
    return;
  }
  const snapshot: Snapshot = {
    path: loaded.path,
    dependencies: loaded.dependencies,
    cwd,
    processCwd: process.cwd(),
    nodeEnv,
    configEnv: configEnvKey(env),
    covered: [],
    config: {},
  };
  for (const field of sharedFields) {
    const desc = Object.getOwnPropertyDescriptor(loaded.config, field);
    if (desc) {
      if (!('value' in desc) || !isShareable(desc.value, new Set())) {
        continue;
      }
      Object.defineProperty(snapshot.config, field, { value: desc.value, enumerable: true });
    }
    snapshot.covered.push(field);
  }
  writeFileSync(ownedFile, JSON.stringify(snapshot));
}

export function readConfigSnapshot(
  path: string,
  cwd: string,
  fields: ReadonlyArray<keyof UserConfig>,
  env?: ConfigEnv,
): LoadUserConfigResult | undefined {
  const file = process.env.VP_CONFIG_SNAPSHOT_FILE;
  if (!file || ownedFile) {
    return undefined;
  }
  try {
    const snapshot = parseJsonObject(readFileSync(file, 'utf8'));
    const { config, dependencies, covered } = snapshot;
    if (
      snapshot.path === path &&
      snapshot.cwd === cwd &&
      snapshot.processCwd === process.cwd() &&
      snapshot.nodeEnv === process.env.NODE_ENV &&
      snapshot.configEnv === configEnvKey(env) &&
      isObjectValue(config) &&
      Array.isArray(dependencies) &&
      dependencies.every((entry) => typeof entry === 'string') &&
      Array.isArray(covered) &&
      fields.every((field) => covered.includes(field))
    ) {
      return { path, dependencies, config };
    }
  } catch {
    // A missing or unreadable snapshot is a cache miss.
  }
  return undefined;
}
