import path from 'node:path';

import type {
  ConfigEnv,
  ConfigPluginContext,
  Plugin,
  PluginOption,
  ResolvedConfig,
  UserConfig,
} from 'vite';

import { isMetadataRead } from '../raw-config-scope.ts';
import { hookError } from '../utils/error.ts';
import { realPath } from '../utils/path.ts';
import { hasOtherValues, restoreClientEnv, unloadSchema, unloadUnusedSchema } from './own-env.ts';
import {
  checkFinalRoot,
  claimResolution,
  configRoot,
  isAutoLoaded,
  isSchemaOff,
  isTestProject,
  isVitestConfig,
  loadedSchema,
  ownSchemaRoot,
  recordRootConfig,
  rootConfig,
  startEnvironment,
} from './process-schema.ts';
import type { DotenvPlugins } from './schema-plugins.ts';
import { DOTENV_SCHEMA_FILE, hasDotenvSchema, schemaEntryFiles } from './varlock.ts';
import { defineClientEnv, isServer } from './vite5.ts';
import { warnOnce } from './warn-once.ts';

// The import of this module runs before the code of vite.config.ts.
startEnvironment();

export interface DotenvOptions {
  /**
   * Load and validate `.env.schema` in `vp dev`, `vp build`, `vp preview`, and
   * `vp test`. `'auto'` loads it when the Vite `root`, or else `envDir`, has
   * `.env.schema` or a `package.json` that sets `varlock.loadPath`.
   * @default 'auto'
   */
  schema?: boolean | 'auto';

  /**
   * Fail `vp build` when a sensitive value appears in the client output.
   * @default true
   */
  scanBuildOutput?: boolean;

  /**
   * How the built SSR code gets its env, passed to varlock's Vite
   * integration: `'init-only'` expects a process started by `varlock run`,
   * `'auto-load'` loads the schema when the server starts, and
   * `'resolved-env'` embeds the resolved values in the server bundle.
   * @default 'init-only'
   */
  ssrInjectMode?: 'init-only' | 'auto-load' | 'resolved-env';
}

/** The directory of the schema that `config` uses, or `undefined` without one. */
function findSchema(
  context: ConfigPluginContext,
  config: UserConfig,
  env: ConfigEnv,
): string | undefined {
  const isProject = isTestProject(config);
  const root = configRoot(context, config, env);
  const own = ownSchemaRoot(config, root);
  if (!isProject && isVitestConfig(config)) {
    const isOff = config.dotenv?.schema === false;
    recordRootConfig({ isSchemaOff: isOff, schemaRoot: own, mode: env.mode });
  }
  if (isSchemaOff(config)) {
    return undefined;
  }
  const schemaRoot = own ?? (isProject ? rootConfig()?.schemaRoot : undefined);
  if (schemaRoot === undefined && config.dotenv?.schema === true) {
    const directory = path.resolve(root, config.envDir || '');
    throw hookError(
      `\`dotenv.schema\` is true, but ${directory} has no ${DOTENV_SCHEMA_FILE} and its package.json sets no \`varlock.loadPath\`. Run \`vp dotenv init\` there to create one.`,
    );
  }
  return schemaRoot;
}

/**
 * Warn about a schema in the working directory that `config` does not use,
 * because its root is another directory.
 */
function warnAboutUnusedSchema(config: ResolvedConfig): void {
  const root = realPath(config.root);
  const directory = realPath(process.cwd());
  if (root !== directory && hasDotenvSchema(directory)) {
    const envDir = path.relative(root, directory).split(path.sep).join('/');
    warnOnce(
      config,
      `${schemaEntryFiles(directory)[0]} has no effect, because the Vite root is ${root}. Vite+ loads the schema of the root, or else of \`envDir\`. To use this one, set \`envDir: '${envDir}'\` in vite.config.ts. If the app needs no schema, set \`dotenv: { schema: false }\`.`,
    );
  }
}

/** Check a config that can have a schema, and has none now. */
function checkWithoutSchema(config: ResolvedConfig, env: ConfigEnv): void {
  checkFinalRoot(config);
  if (isTestProject(config)) {
    return;
  }
  warnAboutUnusedSchema(config);
  if (env.command === 'serve' && !env.isPreview && !isVitestConfig(config)) {
    // `vp dev` restarts when `vp dotenv init` creates the schema.
    const directories = new Set([config.root, config.envDir || config.root]);
    for (const directory of directories) {
      config.configFileDependencies.push(`${directory}/${DOTENV_SCHEMA_FILE}`);
    }
  }
}

/**
 * The plugins of one config resolution.
 *
 * `vite-plus:dotenv` looks for a schema in its `config` hook, where the command
 * line and Vitest have set the root, and the `dotenv` options are merged. When
 * it finds one, it loads the env and gives the three plugins their other
 * hooks, which Vite reads after the `config` hooks.
 */
function createDotenvPlugins(): Array<Plugin> {
  let ownResolution: ConfigEnv | undefined;
  // Vite drops the plugins of the other entries in composed configs.
  const apply = (_config: UserConfig, env: ConfigEnv): boolean => {
    if (claimResolution(env)) {
      ownResolution = env;
    }
    return ownResolution === env;
  };
  const plugins: DotenvPlugins = {
    main: { name: 'vite-plus:dotenv', apply, enforce: 'pre' },
    integration: {
      name: 'vite-plus:dotenv-integration',
      apply,
      enforce: 'post',
      // The last `config` hook, for `defineClientEnv`.
      config: { order: 'post', handler: () => undefined },
    },
    scan: {
      name: 'vite-plus:dotenv-scan-build-output',
      apply,
      // After `integration`, which ends the env of a build that a test calls. The
      // scan can fail.
      enforce: 'post',
      // Vite resolves the config again for each environment of a build. One
      // instance knows the client output when the server bundle closes.
      sharedDuringBuild: true,
    },
  };
  const { main } = plugins;
  main.config = {
    // Before the plugins that read `process.env` in their `config` hook.
    order: 'pre',
    async handler(config, env) {
      if (isMetadataRead()) {
        return undefined;
      }
      try {
        const schemaRoot = findSchema(this, config, env);
        if (schemaRoot === undefined) {
          if (loadedSchema()?.isReplaceable && !isAutoLoaded()) {
            // The user deleted the schema or turned it off, and `vp dev` restarts.
            unloadSchema();
          }
          const isOff = isSchemaOff(config);
          let ownConfig: ResolvedConfig | undefined;
          const restoreEnv = defineClientEnv(plugins.integration, () =>
            hasOtherValues() ? restoreClientEnv : undefined,
          );
          main.configResolved = {
            // Before a plugin that copies `config.env`.
            order: 'pre',
            handler(resolved) {
              ownConfig = resolved;
              restoreEnv(resolved);
              restoreClientEnv(resolved);
              if (!isOff) {
                checkWithoutSchema(resolved, env);
              }
            },
          };
          if (isTestProject(config)) {
            // oxlint-disable-next-line typescript/no-misused-promises -- Vitest awaits the hook.
            main.configureVitest = ({ vitest }) => unloadUnusedSchema(vitest);
          }
          if (!isVitestConfig(config)) {
            main.resolveId = {
              // Other imports do not call the hook, except in Vite 5.
              filter: { id: /^varlock\/env$/ },
              async handler(id, _importer, options) {
                const isEnv = id === 'varlock/env' && !isServer(this.environment, options);
                if (isEnv && ownConfig !== undefined) {
                  const { warnAboutMissingEnv } = await import('./client-env.ts');
                  warnAboutMissingEnv(ownConfig);
                }
                return undefined;
              },
            };
          }
          if (env.command === 'build') {
            // The last hook before Vite reads the env. Another build can load its
            // schema until then.
            plugins.integration.configEnvironment = {
              order: 'post',
              async handler() {
                if (hasOtherValues()) {
                  const { replaceHtmlKeys } = await import('./client-env.ts');
                  main.transformIndexHtml = {
                    order: 'pre',
                    handler: (html) => ownConfig && replaceHtmlKeys(html, ownConfig),
                  };
                }
              },
            };
          }
          return undefined;
        }
        // Other projects do not pay for the modules that load a schema.
        const { applySchema } = await import('./schema-plugins.ts');
        return await applySchema(this, plugins, schemaRoot, config, env);
      } catch (error) {
        if (!isTestProject(config)) {
          throw error;
        }
        // `vp test --project` can leave this project out.
        main.configureVitest = () => {
          throw error;
        };
        return undefined;
      }
    },
  };
  return [main, plugins.integration, plugins.scan];
}

const DOTENV_ENTRY = Symbol.for('vite-plus:dotenv-entry');

const createEntryPlugins = async () => createDotenvPlugins();

/**
 * The entry that `defineConfig` and `defineProject` add to `plugins`.
 *
 * It is a promise in shape: Vite awaits each entry of `plugins` when it
 * resolves a config, so every resolution gets its own plugins. Resolutions can
 * share a config object, for example when several test projects export the
 * config of one package, and hooks that one of them adds to a shared plugin
 * would also run in the others.
 */
export const dotenvEntry: Promise<Array<PluginOption>> & { [DOTENV_ENTRY]: true } = {
  [DOTENV_ENTRY]: true,
  [Symbol.toStringTag]: 'Promise',
  // oxlint-disable-next-line unicorn/no-thenable -- Vite awaits plugin entries; a thenable creates the plugins then.
  then: (onFulfilled, onRejected) => createEntryPlugins().then(onFulfilled, onRejected),
  catch: (onRejected) => createEntryPlugins().catch(onRejected),
  finally: (onFinally) => createEntryPlugins().finally(onFinally),
};

/** Whether `plugin` is a `dotenvEntry`, also of another copy of vite-plus. */
export function isDotenvEntry(plugin: unknown): boolean {
  return typeof plugin === 'object' && plugin !== null && DOTENV_ENTRY in plugin;
}
