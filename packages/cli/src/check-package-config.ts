import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { JsNearestConfigContext } from '../binding/index.js';
import { readStaticFields } from './load-user-config.ts';
import { fmt } from './resolve-fmt.ts';
import { recordConfigLoad } from './slow-config-note.ts';
import { isPlainObject } from './utils/json-value.ts';
import { findViteConfigUp } from './utils/vite-config-lookup.ts';

/**
 * If the workspace root has no block for a tool, `vp check` starts the tool without `-c`.
 * The tool then reads the nearest config, for example the one of the package, and continues
 * with the parent directories if that config has no block either. Evaluate the nearest
 * config here if several runs would do so, and return its entry for the snapshot. Returns
 * nothing if the runs load it themselves.
 */
export async function evaluateNearestConfig(
  { cwd, reads, envs }: JsNearestConfigContext,
  rootFile: string | undefined,
): Promise<string | undefined> {
  const file = findViteConfigUp(cwd, path.parse(cwd).root);
  // The root config is already loaded.
  if (!file || file === rootFile) {
    return undefined;
  }
  const dynamicReads = reads.filter((field) => !readStaticFields(file, [field]));
  if (dynamicReads.length < 2) {
    return undefined;
  }
  // The first of several runs is always fmt. Like Rust, let the inherited variables win.
  const tool = await fmt();
  const worker = new URL(`./check-config-worker${path.extname(import.meta.url)}`, import.meta.url);
  const child = spawn(process.execPath, [fileURLToPath(worker), file, ...dynamicReads], {
    cwd,
    env: { ...tool.envs, ...envs },
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
  });
  let entry: string | undefined;
  child.on('message', (message) => {
    // The config itself can send a message too.
    if (!isPlainObject(message)) {
      return;
    }
    if ('durationMs' in message && typeof message.durationMs === 'number') {
      recordConfigLoad([file], message.durationMs);
    }
    if ('entry' in message && typeof message.entry === 'string') {
      ({ entry } = message);
    }
  });
  try {
    await Promise.all([once(child, 'disconnect'), once(child, 'exit')]);
  } catch {
    // The process could not start.
  }
  // The config can return its settings and still report a failure through the exit code. Only
  // the process of a tool can pass that on, so the tools must load the config themselves.
  return child.exitCode === 0 ? entry : undefined;
}
