import { statSync } from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';

import { readLiteralConfig } from '../binding/index.js';
import type { ConfigEnv, UserConfig } from './index.ts';
import { ensureVitePlusLintRuleDefaults } from './oxlint-plugin-config.ts';
import { rawConfigScope } from './raw-config-scope.ts';
import { configLoadError } from './utils/error.ts';
import { parseJsonObject } from './utils/json-value.ts';
import { pkgRoot } from './utils/path.ts';
import { findViteConfig } from './utils/vite-config-lookup.ts';

const staticFields = new Set<keyof UserConfig>(['check', 'lint', 'fmt', 'run', 'pack', 'staged']);

export interface LoadUserConfigOptions<K extends keyof UserConfig = keyof UserConfig> {
  /** Directory for config discovery and relative paths. Defaults to process.cwd(). */
  cwd?: string;
  /** Read this file instead of searching cwd. A missing explicit file is an error. */
  configFile?: string;
  /** Argument for a config function. Defaults to the CLI's build command in development mode. */
  configEnv?: ConfigEnv;
  /** Only return these top-level fields. Omit to load the entire config. */
  fields?: ReadonlyArray<K>;
  /** Skip the static read of selected fields. Defaults to false. */
  skipStaticExtraction?: boolean;
}

export interface LoadUserConfigResult<K extends keyof UserConfig = keyof UserConfig> {
  /** Absolute path of the selected file. */
  path: string;
  /** Absolute watch paths, including the config file and the files Vite bundles with it. */
  dependencies: Array<string>;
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

function selectFields(config: UserConfig, fields: LoadUserConfigOptions['fields']): UserConfig {
  if (!fields) {
    return config;
  }
  // Read each requested getter once and preserve explicitly undefined values.
  const entries: Array<[keyof UserConfig, unknown]> = [];
  for (const key of new Set(fields)) {
    if (Object.hasOwn(config, key)) {
      entries.push([key, config[key]]);
    }
  }
  return Object.fromEntries(entries);
}

function withVitePlusLintDefaults(
  result: LoadUserConfigResult,
  configFile: string,
  fields: LoadUserConfigOptions['fields'],
): LoadUserConfigResult {
  if (
    (fields !== undefined && !fields.includes('lint')) ||
    !/^vite\.config\.[cm]?[jt]s$/.test(path.basename(configFile))
  ) {
    return result;
  }
  const lintDescriptor = Object.getOwnPropertyDescriptor(result.config, 'lint');
  if (!lintDescriptor || !('value' in lintDescriptor)) {
    return result;
  }
  const lint: unknown = lintDescriptor.value;
  if (!lint || typeof lint !== 'object' || Array.isArray(lint)) {
    return result;
  }
  const defaulted = ensureVitePlusLintRuleDefaults(
    lint,
    path.join(pkgRoot, 'dist', 'oxlint-plugin.js'),
  );
  if (fields === undefined) {
    // The export can be frozen. Copy its descriptors to keep unrelated getters lazy.
    const config = Object.defineProperties(
      {},
      {
        ...Object.getOwnPropertyDescriptors(result.config),
        lint: { ...lintDescriptor, value: defaulted },
      },
    );
    Reflect.setPrototypeOf(config, Reflect.getPrototypeOf(result.config));
    return { ...result, config };
  }
  return {
    ...result,
    config: {
      ...result.config,
      lint: defaulted,
    },
  };
}

/**
 * Read the config as declared, without Vite plugin hooks or path normalization.
 * Selected tool fields may skip imports, top-level code and the config function.
 * If any requested field needs evaluation, read them all from the same export.
 */
export function loadUserConfig<K extends keyof UserConfig = keyof UserConfig>(
  options?: LoadUserConfigOptions<K>,
): Promise<LoadUserConfigResult<K> | undefined>;
export async function loadUserConfig(
  options: LoadUserConfigOptions = {},
): Promise<LoadUserConfigResult | undefined> {
  const { configFile, configEnv, fields, skipStaticExtraction } = options;
  const cwd = path.resolve(options.cwd ?? '.');
  const file = configFile === undefined ? findViteConfig(cwd) : path.resolve(cwd, configFile);
  if (!file) {
    return undefined;
  }

  try {
    if (configFile === '') {
      throw new Error('Config file path must not be empty.');
    }
    const snapshotFile = process.env.VP_CONFIG_SNAPSHOT_FILE;
    if (
      snapshotFile &&
      !configEnv &&
      fields?.length === 1 &&
      (fields[0] === 'lint' || fields[0] === 'fmt')
    ) {
      const { readCheckSnapshot } = await import('./config-snapshot.ts');
      const snapshot = readCheckSnapshot(snapshotFile, file, cwd, fields[0]);
      if (snapshot) {
        return withVitePlusLintDefaults(snapshot, file, fields);
      }
    }
    // defineConfig injects internal plugins. Read the actual export if a caller
    // asks for plugins or the full config, even when the source is literal.
    if (
      !skipStaticExtraction &&
      fields?.every((field) => staticFields.has(field)) &&
      process.env.VP_SKIP_STATIC_CONFIG !== '1'
    ) {
      const json = readLiteralConfig(file, [...fields]);
      if (json !== null) {
        return withVitePlusLintDefaults(
          { path: file, dependencies: [file], config: parseJsonObject(json) },
          file,
          fields,
        );
      }
    }

    // Vite's bundler can resolve a missing .js entry to a .ts sibling.
    if (configFile !== undefined && !statSync(file).isFile()) {
      throw new Error('Config path must point to a file.');
    }
    const { loadConfigFromFile } = await import('vite');
    const loaded = await rawConfigScope.run('metadata', () =>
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
    // Match Vite's resolution of bundle inputs. Watchers use native path separators.
    const dependencies = new Set([file]);
    for (const dependency of loaded.dependencies) {
      dependencies.add(path.resolve(dependency));
    }
    // Inspect only a data property so an unrequested plugins getter stays lazy.
    observePluginPromises(Object.getOwnPropertyDescriptor(config, 'plugins')?.value);
    return withVitePlusLintDefaults(
      { path: file, dependencies: [...dependencies], config: selectFields(config, fields) },
      file,
      fields,
    );
  } catch (error) {
    throw configLoadError(file, error);
  }
}
