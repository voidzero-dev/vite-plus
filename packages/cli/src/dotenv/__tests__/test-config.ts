import type { ConfigEnv, InlineConfig, ResolvedConfig } from 'vite';
import { createLogger, resolveConfig } from 'vite';

export interface TestConfig {
  resolved: ResolvedConfig;
  /** The warnings of the resolved config, also those that follow later. */
  warnings: Array<string>;
}

/** Resolve `config` as Vite does for a command, without a config file. */
export async function resolveTestConfig(
  config: InlineConfig,
  { command, mode, isPreview = false }: ConfigEnv,
): Promise<TestConfig> {
  const warnings: Array<string> = [];
  const customLogger = createLogger('silent');
  customLogger.warn = (message) => void warnings.push(message);
  const inline: InlineConfig = { configFile: false, customLogger, ...config };
  const resolved = await resolveConfig(inline, command, mode, mode, isPreview);
  return { resolved, warnings };
}
