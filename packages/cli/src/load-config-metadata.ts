import { statSync } from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';

import type { ConfigEnv, UserConfig } from './index.ts';
import { rawConfigScope } from './raw-config-scope.ts';
import { readStaticConfig } from './static-config.ts';
import { findViteConfig } from './utils/vite-config-lookup.ts';

export interface LoadConfigMetadataOptions<K extends keyof UserConfig = keyof UserConfig> {
  /** Directory for config discovery and relative paths. Defaults to process.cwd(). */
  cwd?: string;
  /** Read this file instead of searching cwd. A missing explicit file is an error. */
  configFile?: string;
  /** Argument for a config function. Defaults to the CLI's build command in development mode. */
  configEnv?: ConfigEnv;
  /** Only return these top-level fields. Omit to load the entire config. */
  fields?: ReadonlyArray<K>;
}

export interface ConfigMetadata<K extends keyof UserConfig = keyof UserConfig> {
  /** Absolute path of the selected file. */
  path: string;
  config: Pick<UserConfig, K>;
}

// Plugin constructors outside lazyPlugins can start promises during evaluation.
// Vite normally awaits them when it flattens plugins. Observe their rejections
// without forcing deferred factories or consuming the original promises.
function observePluginPromises(value: unknown): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      observePluginPromises(entry);
    }
  } else if (types.isPromise(value)) {
    void value.then(observePluginPromises, () => {});
  }
}

/**
 * Read the config as declared, without Vite plugin hooks or path normalization.
 * A dynamic file still runs its imports, top-level code and config function.
 */
export function loadConfigMetadata<K extends keyof UserConfig = keyof UserConfig>(
  options?: LoadConfigMetadataOptions<K>,
): Promise<ConfigMetadata<K> | undefined>;
export async function loadConfigMetadata(
  options: LoadConfigMetadataOptions = {},
): Promise<ConfigMetadata | undefined> {
  const { configFile, configEnv, fields } = options;
  const cwd = path.resolve(options.cwd ?? '.');
  const file = configFile === undefined ? findViteConfig(cwd) : path.resolve(cwd, configFile);
  if (!file) {
    return undefined;
  }

  try {
    if (configFile === '') {
      throw new Error('Config file path must not be empty.');
    }
    // defineConfig injects internal plugins. Read the actual export if a caller
    // asks for plugins or the full config, even when the source is literal.
    if (fields && !fields.includes('plugins')) {
      const config = readStaticConfig(file, fields);
      if (config) {
        return { path: file, config };
      }
    }

    // Vite's bundler can resolve a missing .js entry to a .ts sibling.
    if (configFile !== undefined && !statSync(file).isFile()) {
      throw new Error('Config path must point to a file.');
    }
    const { loadConfigFromFile } = await import('vite');
    const loaded = await rawConfigScope.run(true, () =>
      loadConfigFromFile(
        configEnv ?? { command: 'build', mode: 'development', isSsrBuild: false, isPreview: false },
        file,
        cwd,
        'silent',
      ),
    );
    if (!loaded) {
      throw new Error('Config file not found.');
    }
    const { config } = loaded;
    // Avoid evaluating unrelated getters when selecting a field.
    observePluginPromises(Object.getOwnPropertyDescriptor(config, 'plugins')?.value);
    if (!fields) {
      return { path: file, config };
    }
    const selected = Object.fromEntries(
      [...new Set(fields)].flatMap((key) =>
        Object.hasOwn(config, key) ? [[key, config[key]]] : [],
      ),
    );
    return { path: file, config: selected };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw Object.assign(
      new Error(`Failed to load config from ${file}: ${message}`, { cause: error }),
      {
        code: 'ERR_VP_CONFIG',
      },
    );
  }
}
