// The hooks of the dotenv plugins for a config that has a schema.
// `vite-plugin.ts` imports this module only then, so other projects do not pay
// for it.

import type { ConfigEnv, ConfigPluginContext, Plugin, ResolvedConfig, UserConfig } from 'vite';
import { mergeConfig } from 'vite';

import { scanHooks } from './build-scan.ts';
import type { ClientEnvOptions, RemovedKeys } from './client-env.ts';
import { checkHtml, filterClientEnv, replaceHtmlKeys, warnAboutRemovedKeys } from './client-env.ts';
import { removeCopiedVariables, warnAboutCopies, withoutCopies } from './copied-env.ts';
import {
  CLIENT_INIT_TAG,
  explainLeakErrors,
  refreshBeforeRestart,
  watchEnvFiles,
} from './dev-server.ts';
import { callConfigHooks, integrationHooks } from './integration-hooks.ts';
import type { VarlockLoadState, VarlockPluginOptions } from './integration.ts';
import { BUILD_PHASE, loadFailed } from './integration.ts';
import { currentLoadRequest } from './load-request.ts';
import type { LoadOptions } from './load-schema.ts';
import {
  keepLoadedEnv,
  keepSetVariables,
  loadBeforeConfig,
  loadSchema,
  recordInheritedEnv,
} from './load-schema.ts';
import { testItems } from './own-env.ts';
import { isParentSecret } from './parent-env.ts';
import {
  allowOtherSchema,
  checkFinalRoot,
  configRoot,
  directoryToLoad,
  flattenPlugins,
  isTestProject,
  isTestWorker,
  isVitestConfig,
  ownSchemaRoot,
} from './process-schema.ts';
import { processState } from './process-state.ts';
import { hiddenVariable } from './task-env.ts';
import { hasTestEnv, runWithTestEnv, serverInitCode, startCommandEnv } from './test-env-setup.ts';
import { testEnvOf } from './test-env-sources.ts';
import {
  endCommandEnv,
  endEnvAfterBuild,
  endEnvAfterConfig,
  keepWorkerEnv,
  schemaForProject,
  testHooks,
} from './test-run.ts';
import {
  checkLoadedEnv,
  stopInvalidBuild,
  vpCommand,
  warnAboutSecondIntegration,
} from './validation.ts';
import { importVarlock } from './varlock-modules.ts';
import { hasDotenvSchema } from './varlock.ts';
import { unloadedEnvDir } from './vite-env-files.ts';
import { defineClientEnv } from './vite5.ts';

/** The dotenv plugins of one config resolution. */
export interface DotenvPlugins {
  /** Loads the schema, and checks the config and its env. */
  main: Plugin;
  /** Has the hooks of the varlock integration. */
  integration: Plugin;
  /** Looks for secrets in the client output of a build. */
  scan: Plugin;
}

/** The variable `key`, also when a cached `vp run` task hides it. */
const readVariable = (key: string) => process.env[key] ?? hiddenVariable(key);

/**
 * The checks for a variable that the user set. varlock removes the values of an
 * earlier load from `process.env`, but not those that a worker of `vp test` has
 * from the tests, and not the secrets that `varlock run` gave to this process.
 * Its public values count: they can come from the schema of a workspace root.
 */
function environmentChecks(): Pick<ClientEnvOptions, 'isInEnvironment' | 'isParentSecret'> {
  const ofTests = testItems(process.env);
  const isSecret = (key: string) => !ofTests.has(key) && isParentSecret(key, readVariable(key));
  return {
    isInEnvironment: (key) =>
      readVariable(key) !== undefined && !ofTests.has(key) && !isSecret(key),
    isParentSecret: isSecret,
  };
}

/**
 * Load the schema in `directory` for `config`, and give `plugins` their hooks.
 * Returns the config that they add.
 *
 * Builds can run in parallel, and each one must have its own env until this
 * function returns. For example, the integration ends the process when it finds
 * an invalid env in its `config` hook. So one call follows the other.
 */
export async function applySchema(...args: Parameters<typeof applyNow>): Promise<UserConfig> {
  const state = processState();
  const call = state.lastCall.then(() => applyNow(...args));
  state.lastCall = call.catch(() => {});
  return await call;
}

async function applyNow(
  context: ConfigPluginContext,
  plugins: DotenvPlugins,
  directory: string,
  config: UserConfig,
  env: ConfigEnv,
): Promise<UserConfig> {
  const isVitest = isVitestConfig(config);
  const isBuild = env.command === 'build';
  const inherited = !isVitest && isTestWorker() ? recordInheritedEnv() : undefined;
  /** Whether a global setup or a test file of `vp test` calls this command. */
  const isInTests = !isVitest && (inherited !== undefined || hasTestEnv());
  // A command in a test process gives the env back. The configs of a test run
  // can have different schemas too: that is an error only when their tests run
  // (`test-run.ts`).
  const configSchema = isVitest || isInTests ? directory : directoryToLoad(directory);
  const root = configRoot(context, config, env);
  // Before the modules of varlock copy `process.env`.
  const copies = removeCopiedVariables(directory, env.mode);
  const varlock = await importVarlock(root, directory, env.mode);
  if (inherited !== undefined) {
    keepWorkerEnv(varlock, configSchema, inherited);
  }
  if (isInTests && env.isPreview) {
    // Only server code reads the env, and it runs next to the tests.
    endCommandEnv();
    return {};
  }
  if (isInTests) {
    startCommandEnv();
  }
  const { integration } = varlock;
  const options: VarlockPluginOptions = {
    // Test workers get the env through `process.env`. With `'resolved-env'`,
    // the module cache of Vitest would store the secrets on disk.
    ssrInjectMode: isVitest ? 'init-only' : config.dotenv?.ssrInjectMode,
    ssrEntryModuleIds: [],
  };
  const isProject = isTestProject(config);
  const schemaRoot = isProject ? schemaForProject(directory) : configSchema;
  const outputHasSecrets = options.ssrInjectMode === 'resolved-env';
  const loadOptions: LoadOptions = {
    mode: env.mode,
    isProvisional: isProject,
    isBuild,
    outputHasSecrets,
    testEnv: isVitest
      ? withoutCopies(testEnvOf(config.test), schemaRoot, env.mode, varlock.userEnv())
      : undefined,
  };
  loadSchema(varlock, schemaRoot, loadOptions);
  const request = currentLoadRequest();
  const lastState = (): VarlockLoadState => {
    const { varlockLoadedEnv, varlockLastError } = integration;
    return { varlockLoadedEnv, varlockLastError };
  };
  let ownState = lastState();
  options.rootDir = schemaRoot;
  if (isBuild) {
    const envFiles = { root, envDir: config.envDir, mode: env.mode };
    const unloaded = unloadedEnvDir(envFiles, integration.varlockLoadedEnv);
    stopInvalidBuild(integration, { outputHasSecrets, unloaded });
  }
  let ownEnv = isVitest || env.isPreview ? undefined : keepLoadedEnv(varlock, schemaRoot);
  /** Whether the process has the env of the tests, next to this dev server. */
  let isGuest = false;
  const ensureOwnEnv = () => {
    if (isGuest) {
      return;
    }
    ownEnv?.ensure();
    if (!isBuild) {
      delete process.env[BUILD_PHASE];
    }
  };
  const withOwnEnv = <T>(action: () => T): T => {
    if (isVitest) {
      return runWithTestEnv(action);
    }
    ensureOwnEnv();
    if (!isGuest || ownEnv === undefined) {
      return action();
    }
    if (loadFailed(integration)) {
      // `run` cannot give a failed load back, and no command uses its env.
      endCommandEnv();
    }
    return ownEnv.run(action);
  };

  const ownOptions: VarlockPluginOptions = {
    ...options,
    // The integration reads it in its `config` hook, after it waited for the plugins
    // of the config. A command that runs next to this one can have replaced the env
    // then, and an invalid env ends the process there.
    get rootDir() {
      ensureOwnEnv();
      return schemaRoot;
    },
  };
  const createIntegration = () =>
    flattenPlugins(integration.varlockVitePlugin(isVitest ? options : ownOptions));
  const integrationPlugins = createIntegration();
  const { config: added, externals } = await callConfigHooks(
    context,
    integrationPlugins,
    config,
    env,
  );
  const serverInitNeedsKey =
    isBuild &&
    outputHasSecrets &&
    // An item without a type gives a text, as in `@encryptInjectedEnv=$VERCEL`.
    Boolean(integration.varlockLoadedEnv?.settings?.encryptInjectedEnv);
  const hooks = integrationHooks(integrationPlugins, {
    externals: isBuild ? externals : [],
    serverInitHasSecrets: outputHasSecrets,
    serverInitNeedsKey,
    // A server with the resolved secrets has its own env.
    serverInitCode:
      (isVitest || isInTests) && !outputHasSecrets ? serverInitCode(isVitest) : undefined,
    isBuild,
    withOwnEnv,
  });
  const { transformIndexHtml } = hooks;
  // Another config can replace the env of the process, such as the one of a dev
  // server that a plugin starts in a build.
  ensureOwnEnv();
  if (currentLoadRequest() === request) {
    // For a dev server, the integration loaded an invalid env again.
    ownState = lastState();
  }

  let removed: ReadonlyArray<RemovedKeys> = [];
  let ownConfig: ResolvedConfig | undefined;
  const applyEnv = (resolved: ResolvedConfig, state: VarlockLoadState) => {
    ownConfig = resolved;
    const command = vpCommand(resolved, env);
    warnAboutCopies(resolved, copies, state.varlockLoadedEnv);
    if (command !== 'preview') {
      removed = filterClientEnv(resolved, state, {
        ...environmentChecks(),
        keepsUndeclared:
          isTestProject(resolved) && ownSchemaRoot(resolved, resolved.root) === undefined,
      });
      warnAboutRemovedKeys(resolved, state, removed);
    }
    checkLoadedEnv(state, resolved, command);
    warnAboutSecondIntegration(
      resolved,
      integrationPlugins.map(({ name }) => name),
    );
  };

  if (isVitest) {
    // The projects of a run decide together what this process loads.
    const { main, adaptTransform } = testHooks(varlock, options, (resolved) =>
      applyEnv(resolved, integration),
    );
    // The HTML page of a browser test is not a page of the app.
    delete hooks.transformIndexHtml;
    hooks.transform = adaptTransform(hooks.transform);
    Object.assign(plugins.main, main);
  } else {
    const restoreEnv = defineClientEnv(plugins.integration, () => {
      ensureOwnEnv();
      return (view) => {
        filterClientEnv(view, ownState, { ...environmentChecks(), keepsUndeclared: false });
      };
    });
    plugins.main.configResolved = {
      // Before a plugin that copies `config.env`.
      order: 'pre',
      handler(resolved) {
        ensureOwnEnv();
        checkFinalRoot(resolved);
        restoreEnv(resolved);
        applyEnv(resolved, ownState);
        if (vpCommand(resolved, env) === 'dev') {
          watchEnvFiles(resolved, ownState.varlockLoadedEnv);
          explainLeakErrors(resolved.logger);
        }
      },
    };
    if (ownEnv !== undefined) {
      // The last hook before Vite reads `process.env` for the client env.
      plugins.main.configEnvironment = { order: 'post', handler: () => ensureOwnEnv() };
      // After a plugin that starts a server here, for those that read
      // `process.env` later.
      plugins.main.buildStart = { order: 'post', sequential: true, handler: ensureOwnEnv };
    }
    if (!isBuild && !env.isPreview) {
      plugins.main.configureServer = {
        // Before a plugin that answers requests itself.
        order: 'pre',
        handler(server) {
          // For server code that reads `ENV` when it handles a request.
          server.middlewares.use((_request, _response, next) => {
            ensureOwnEnv();
            next();
          });
          const serverEnv = ownEnv;
          refreshBeforeRestart(server, () => {
            if (isGuest) {
              // The next config starts with the env of the tests, as this one did.
              return () => {};
            }
            // A build in this process can have left another env, or an invalid one.
            keepSetVariables(varlock, ensureOwnEnv);
            // The hooks of this server run on while the next config loads its env.
            ownEnv = undefined;
            const keepSchema = allowOtherSchema();
            // A load of a directory without a schema would give an empty env.
            if (hasDotenvSchema(schemaRoot)) {
              loadBeforeConfig(varlock, schemaRoot);
            }
            return () => {
              // Without an env of its own, the server shows the errors of the last load.
              ownEnv = loadFailed(integration) ? undefined : serverEnv;
              keepSchema();
            };
          });
        },
      };
    }
    // The integration removes its own hook for SvelteKit, which warns about
    // every plugin that has one.
    if (transformIndexHtml !== undefined) {
      plugins.main.transformIndexHtml = {
        order: 'pre',
        handler(html, page) {
          checkHtml(html, page.path, removed);
          if (page.server !== undefined) {
            return [CLIENT_INIT_TAG];
          }
          return ownConfig && replaceHtmlKeys(html, ownConfig);
        },
      };
    }
  }
  Object.assign(plugins.integration, hooks);
  if (isInTests && isBuild) {
    endEnvAfterBuild(plugins, ensureOwnEnv);
  } else if (isInTests) {
    endEnvAfterConfig(plugins, () => {
      isGuest = true;
    });
  }
  if (isBuild && config.dotenv?.scanBuildOutput !== false) {
    Object.assign(plugins.scan, scanHooks(ownState.varlockLoadedEnv));
  }

  /** A build bundles a web worker with the plugins in `worker.plugins` only. */
  const createWorkerPlugin = (): Plugin => {
    const { resolveId, load, transform, renderChunk } = integrationHooks(createIntegration(), {
      externals,
      serverInitHasSecrets: outputHasSecrets,
      serverInitNeedsKey,
      isBuild,
      withOwnEnv,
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
