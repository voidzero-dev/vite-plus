import path from 'node:path';

import type { JsNearestConfigContext } from '../binding/index.js';
import type { SharedConfig } from './config-snapshot.ts';
import { loadUserConfig, readStaticFields } from './load-user-config.ts';
import { fmt } from './resolve-fmt.ts';
import { findViteConfigUp } from './utils/vite-config-lookup.ts';

/**
 * If the workspace root has no block for a tool, `vp check` starts the tool without `-c`.
 * The tool then reads the nearest config, for example the one of the package, and continues
 * with the parent directories if that config has no block either. Evaluate the nearest
 * config here if several runs would do so. Returns nothing if the runs load it themselves.
 */
export async function loadNearestConfig(
  { cwd, reads, envs }: JsNearestConfigContext,
  rootFile: string | undefined,
): Promise<SharedConfig | undefined> {
  const file = findViteConfigUp(cwd, path.parse(cwd).root);
  // The root config is already loaded. A tool also sees its own working directory.
  if (!file || file === rootFile || process.cwd() !== cwd) {
    return undefined;
  }
  // The first of several runs is always fmt. Like Rust, let the inherited variables win.
  const tool = await fmt();
  return withEnvironment({ ...tool.envs, ...envs }, async () => {
    const dynamicReads = reads.filter((field) => !readStaticFields(file, [field]));
    if (dynamicReads.length < 2) {
      return undefined;
    }
    const fields = (['lint', 'fmt'] as const).filter((field) => dynamicReads.includes(field));
    try {
      const result = await loadUserConfig({
        cwd,
        configFile: file,
        fields,
        skipStaticExtraction: true,
      });
      return result && { result, fields };
    } catch {
      // The tool loads the config again and reports the error.
      return undefined;
    }
  });
}

async function withEnvironment<T>(env: NodeJS.ProcessEnv, run: () => Promise<T>): Promise<T> {
  const current = { ...process.env };
  replaceEnvironment(env);
  try {
    return await run();
  } finally {
    replaceEnvironment(current);
  }
}

function replaceEnvironment(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(process.env)) {
    if (!Object.hasOwn(env, name)) {
      delete process.env[name];
    }
  }
  for (const [name, value] of Object.entries(env)) {
    if (process.env[name] !== value) {
      process.env[name] = value;
    }
  }
}
