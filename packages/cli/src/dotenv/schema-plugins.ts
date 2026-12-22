// The hooks of the dotenv plugins for a config that has a schema.
// `vite-plugin.ts` imports this module only then, so other projects do not pay
// for it.

import type { ConfigEnv, ConfigPluginContext, Plugin, ResolvedConfig, UserConfig } from 'vite';
import { mergeConfig } from 'vite';

import { scanHooks } from './build-scan.ts';
import type { RemovedKeys } from './client-env.ts';
import { checkHtml, filterClientEnv, warnAboutRemovedKeys } from './client-env.ts';
import { explainLeakErrors, watchEnvFiles } from './dev-server.ts';
import { callConfigHooks, integrationHooks } from './integration-hooks.ts';
import type { VarlockPluginOptions } from './integration.ts';
import { loadFailed } from './integration.ts';
import { loadSchema } from './load-schema.ts';
import {
  checkFinalRoot,
  configRoot,
  directoryToLoad,
  flattenPlugins,
  isTestProject,
  isVitestConfig,
  ownSchemaRoot,
} from './process-schema.ts';
import { hiddenVariable } from './task-env.ts';
import { schemaForProject, testHooks } from './test-run.ts';
import {
  checkLoadedEnv,
  stopInvalidBuild,
  vpCommand,
  warnAboutSecondIntegration,
} from './validation.ts';
import { importVarlock } from './varlock-modules.ts';

/** The dotenv plugins of one config resolution. */
export interface DotenvPlugins {
  /** Loads the schema, and checks the config and its env. */
  main: Plugin;
  /** Has the hooks of the varlock integration. */
  integration: Plugin;
  /** Looks for secrets in the client output of a build. */
  scan: Plugin;
}

/**
 * Load the schema of `root` for `config`, and give `plugins` their hooks.
 * Returns the config that they add.
 */
export async function applySchema(
  context: ConfigPluginContext,
  plugins: DotenvPlugins,
  root: string,
  config: UserConfig,
  env: ConfigEnv,
): Promise<UserConfig> {
  const varlock = await importVarlock(configRoot(context, config, env), root);
  const { integration } = varlock;
  const isVitest = isVitestConfig(config);
  const isBuild = env.command === 'build';
  const options: VarlockPluginOptions = {
    // Test workers get the env through `process.env`. With `'resolved-env'`,
    // the module cache of Vitest would store the secrets on disk.
    ssrInjectMode: isVitest ? 'init-only' : config.dotenv?.ssrInjectMode,
    ssrEntryModuleIds: [],
  };
  const isProject = isTestProject(config);
  // The configs of a test run can have different schemas. That is an error only
  // when their tests run (`test-run.ts`).
  const configSchema = isVitest ? root : directoryToLoad(root);
  const schemaRoot = isProject ? schemaForProject(root) : configSchema;
  const outputHasSecrets = options.ssrInjectMode === 'resolved-env';
  loadSchema(varlock, schemaRoot, {
    mode: env.mode,
    isProvisional: isProject,
    isBuild,
    outputHasSecrets,
  });
  options.rootDir = schemaRoot;
  if (isBuild) {
    stopInvalidBuild(integration, { outputHasSecrets });
  }

  const createIntegration = () => flattenPlugins(integration.varlockVitePlugin(options));
  const integrationPlugins = createIntegration();
  const { config: added, externals } = await callConfigHooks(
    context,
    integrationPlugins,
    config,
    env,
  );
  const hooks = integrationHooks(integrationPlugins, {
    externals: isBuild ? externals : [],
    serverInitHasSecrets: outputHasSecrets,
  });
  const { transformIndexHtml } = hooks;

  let removed: ReadonlyArray<RemovedKeys> = [];
  const applyEnv = (resolved: ResolvedConfig) => {
    const command = vpCommand(resolved, env);
    if (command !== 'preview') {
      removed = filterClientEnv(resolved, integration, {
        // varlock removed the values of an earlier load from `process.env`.
        isInEnvironment: (key) => (process.env[key] ?? hiddenVariable(key)) !== undefined,
        keepsUndeclared:
          isTestProject(resolved) && ownSchemaRoot(resolved, resolved.root) === undefined,
      });
      warnAboutRemovedKeys(resolved, integration, removed);
    }
    checkLoadedEnv(integration, resolved, command);
    warnAboutSecondIntegration(
      resolved,
      integrationPlugins.map(({ name }) => name),
    );
  };

  if (isVitest) {
    const { main, adaptTransform } = testHooks(varlock, options, applyEnv);
    // The HTML page of a browser test is not a page of the app.
    delete hooks.transformIndexHtml;
    hooks.transform = adaptTransform(hooks.transform);
    Object.assign(plugins.main, main);
  } else {
    plugins.main.configResolved = {
      // Before a plugin that copies `config.env`.
      order: 'pre',
      handler(resolved) {
        checkFinalRoot(resolved);
        applyEnv(resolved);
        if (vpCommand(resolved, env) === 'dev') {
          watchEnvFiles(resolved, integration.varlockLoadedEnv);
          explainLeakErrors(resolved.logger);
        }
      },
    };
    // The integration removes its own hook for SvelteKit, which warns about
    // every plugin that has one.
    if (transformIndexHtml !== undefined) {
      plugins.main.transformIndexHtml = {
        order: 'pre',
        handler: (html, page) => checkHtml(html, page.path, removed),
      };
    }
  }
  Object.assign(plugins.integration, hooks);
  if (isBuild && config.dotenv?.scanBuildOutput !== false) {
    Object.assign(plugins.scan, scanHooks(integration));
  }

  /** A build bundles a web worker with the plugins in `worker.plugins` only. */
  const createWorkerPlugin = (): Plugin => {
    const { resolveId, load, transform, renderChunk } = integrationHooks(createIntegration(), {
      externals,
      serverInitHasSecrets: outputHasSecrets,
    });
    return {
      name: 'vite-plus:dotenv-worker',
      enforce: 'post',
      resolveId,
      load,
      transform,
      renderChunk,
    };
  };
  return mergeConfig(added, {
    // Keep the errors of varlock on the screen.
    ...(loadFailed(integration) && { clearScreen: false }),
    ...(isBuild && { worker: { plugins: () => [createWorkerPlugin()] } }),
  });
}
