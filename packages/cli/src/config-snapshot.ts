import { hash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { types } from 'node:util';

import { ignoreInput, ignoreOutput } from '@voidzero-dev/vite-task-client';

import { readStaticConfigSnapshot } from '../binding/index.js';
import type { ConfigEnv, UserConfig } from './index.ts';
import type { LoadUserConfigResult } from './load-user-config.ts';
import { isObjectValue, parseJsonObject } from './utils/json-value.ts';

export const toolFields = new Set<keyof UserConfig>([
  'check',
  'lint',
  'fmt',
  'run',
  'pack',
  'staged',
]);

// Share Vite's temporary config directory without creating node_modules in
// packages that use a workspace installation.
function createSnapshotDir(): string {
  try {
    let dir = process.cwd();
    while (true) {
      const modules = join(dir, 'node_modules');
      if (statSync(modules, { throwIfNoEntry: false })?.isDirectory()) {
        const temp = join(modules, '.vite-temp');
        mkdirSync(temp, { recursive: true });
        return mkdtempSync(join(temp, 'vp-config-'));
      }
      const parent = dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  } catch {
    // The installation may be read-only.
  }
  return mkdtempSync(join(tmpdir(), 'vp-config-'));
}

export function startConfigSnapshots(): void {
  if (process.env.VP_CONFIG_SNAPSHOT_DIR) {
    return;
  }
  try {
    const dir = createSnapshotDir();
    process.env.VP_CONFIG_SNAPSHOT_DIR = dir;
    process.once('exit', () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // A child may still be exiting.
      }
    });
  } catch {
    // A read-only temp directory must not prevent the command from running.
  }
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

type Source = 'static' | 'runtime';

interface Snapshot {
  source: Source;
  covered: Array<string>;
  config: UserConfig;
  dependencies: Array<string>;
}

// The CLI sets these when launching tools. Include task-specific environment
// values in the digest, without writing the environment to disk.
const launcherEnv = new Set([
  'JS_RUNTIME_NAME',
  'JS_RUNTIME_VERSION',
  'NODE_PACKAGE_MANAGER',
  'OXLINT_TSGOLINT_PATH',
  'VP_RESOLVING_CONFIG_METADATA',
  'VP_VERSION',
  'PATH',
  'NO_COLOR',
  'FORCE_COLOR',
  '_',
]);

function runtimeKey(key: string, cwd: string, env?: ConfigEnv): string {
  // Keep the task runner's tracking identifiers. Each independently cached
  // task must observe its own runtime inputs, including reads outside Vite.
  const entries = Object.keys(process.env)
    .filter((key) => !launcherEnv.has(key))
    .toSorted()
    .map((key) => [key, process.env[key]]);
  const configEnv = env && [env.command, env.mode, env.isSsrBuild, env.isPreview];
  return hash('sha256', JSON.stringify([key, process.cwd(), cwd, configEnv, entries]));
}

function versions(files: Array<string>): string {
  return files
    .map((file) => {
      const stat = statSync(file, { bigint: true });
      return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    })
    .join(',');
}

function read(file: string, source: Source, path: string): Snapshot | undefined {
  try {
    const data = parseJsonObject(readFileSync(file, 'utf8'));
    const { config, covered, dependencies } = data;
    if (
      data.source === source &&
      isObjectValue(config) &&
      Array.isArray(covered) &&
      covered.every((field) => typeof field === 'string') &&
      Array.isArray(dependencies) &&
      dependencies.every((dep) => typeof dep === 'string') &&
      dependencies[0] === path &&
      data.versions === versions(dependencies)
    ) {
      return { source, config, covered, dependencies };
    }
  } catch {
    // Missing, stale or malformed snapshots are cache misses.
  }
  return undefined;
}

function publish(file: string, snapshot: Snapshot): void {
  try {
    // Remote cache headers can contain credentials unavailable to child tasks.
    const cache = snapshot.config.run?.cache;
    if (cache && typeof cache === 'object' && cache.remote?.headers) {
      if (snapshot.source === 'static') {
        // A later run request can still read the literal without executing JS.
        return;
      }
      snapshot = {
        ...snapshot,
        config: { ...snapshot.config, run: undefined },
        covered: snapshot.covered.filter((field) => field !== 'run'),
      };
    }
    const temp = join(dirname(file), randomUUID());
    writeFileSync(
      temp,
      JSON.stringify({ ...snapshot, versions: versions(snapshot.dependencies) }),
      { flag: 'wx', mode: 0o600 },
    );
    renameSync(temp, file);
  } catch {
    // Readers can always load the original file.
  }
}

function extractStatic(file: string, path: string): Snapshot | undefined {
  const result = readStaticConfigSnapshot(path, [...toolFields]);
  if (!result) {
    return undefined;
  }
  const snapshot: Snapshot = {
    source: 'static',
    config: parseJsonObject(result.configJson),
    covered: result.covered,
    dependencies: [path],
  };
  publish(file, snapshot);
  return snapshot;
}

// Separate files let parallel tasks publish complete results without a
// read-modify-write race. A late static writer cannot replace a runtime result.
export function configSnapshots(dir: string, path: string, cwd: string, env?: ConfigEnv) {
  // Each task should track the original config, never its temporary copies.
  ignoreInput(dir);
  ignoreOutput(dir);
  const key = hash('sha256', JSON.stringify([import.meta.dirname, path]));
  const literal = join(dir, `${key}.static.json`);
  const runtime = join(dir, `${runtimeKey(key, cwd, env)}.runtime.json`);

  return {
    lookup(
      fields: ReadonlyArray<keyof UserConfig>,
      skipStatic: boolean,
    ): LoadUserConfigResult | undefined {
      let snapshot = read(runtime, 'runtime', path);
      if (!snapshot && !skipStatic) {
        snapshot = read(literal, 'static', path) ?? extractStatic(literal, path);
      }
      if (snapshot && fields.every((field) => snapshot.covered.includes(field))) {
        return { path, config: snapshot.config, dependencies: snapshot.dependencies };
      }
      return undefined;
    },

    publishRuntime(config: UserConfig, dependencies: Array<string>): void {
      if (types.isProxy(config)) {
        return;
      }
      const snapshot: Snapshot = { source: 'runtime', config: {}, covered: [], dependencies };
      for (const field of toolFields) {
        const desc = Object.getOwnPropertyDescriptor(config, field);
        if (desc) {
          if (!('value' in desc) || !isShareable(desc.value, new Set())) {
            continue;
          }
          Object.defineProperty(snapshot.config, field, { value: desc.value, enumerable: true });
        }
        snapshot.covered.push(field);
      }
      publish(runtime, snapshot);
    },
  };
}
