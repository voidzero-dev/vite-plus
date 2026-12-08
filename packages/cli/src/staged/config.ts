import { loadUserConfig } from '../load-user-config.ts';
import type { StagedConfig } from '../staged-config.ts';
import { configNodeEnv } from '../utils/config-node-env.ts';

export async function resolveStagedConfig(cwd: string): Promise<StagedConfig | undefined> {
  // The config function and its tasks inherit the same environment as before.
  process.env.NODE_ENV = configNodeEnv();
  const result = await loadUserConfig({ cwd, fields: ['staged'] });
  return result?.config.staged;
}
