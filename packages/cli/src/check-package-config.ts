import path from 'node:path';

import { writeCheckSnapshot } from './config-snapshot.ts';
import type { LoadUserConfigResult } from './load-user-config.ts';
import { loadUserConfig, readStaticFields } from './load-user-config.ts';
import { configNodeEnv } from './utils/config-node-env.ts';
import { findViteConfigUp } from './utils/vite-config-lookup.ts';

/** The config of the workspace root, if `vp check` had to evaluate it. */
export interface CheckRootConfig {
  result: LoadUserConfigResult;
  noFmt?: boolean;
  snapshot?: string;
}

let nearest: Promise<string | undefined> | undefined;

/**
 * If the workspace root has no block for a tool, `vp check` starts the tool without `-c`.
 * The tool then reads the nearest config, for example the one of the package, and continues
 * with the parent directories if that config has no block either. Load the nearest config
 * here, so that both tools share one evaluation. Returns the snapshot for the tool.
 */
export async function snapshotNearestConfig(
  field: 'lint' | 'fmt',
  cwd: string,
  root: CheckRootConfig | undefined,
): Promise<string | undefined> {
  const file = findViteConfigUp(cwd, path.parse(cwd).root);
  if (!file || file === root?.result.path || readStaticFields(file, [field])) {
    return root?.snapshot;
  }
  nearest ??= loadNearest(file, cwd, root);
  return nearest;
}

async function loadNearest(
  configFile: string,
  cwd: string,
  root: CheckRootConfig | undefined,
): Promise<string | undefined> {
  process.env.NODE_ENV = configNodeEnv();
  try {
    const result = await loadUserConfig({
      cwd,
      configFile,
      fields: root?.noFmt ? ['lint'] : ['lint', 'fmt'],
      skipStaticExtraction: true,
    });
    const results = [root?.result, result].filter((item) => item !== undefined);
    return writeCheckSnapshot(results, cwd, root?.noFmt);
  } catch {
    // The tool loads the config again and reports the error.
    return root?.snapshot;
  }
}
