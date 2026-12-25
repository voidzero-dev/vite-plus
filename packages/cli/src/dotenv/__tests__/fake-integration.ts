// A varlock integration for specs. It loads no env: each load gives `graph`.

import type { Plugin } from 'vite';
import { vi } from 'vitest';

import type { LoadedEnvGraph, VarlockIntegration, VarlockPluginOptions } from '../integration.ts';
import { BUILD_PHASE, loadedText, loadFailed } from '../integration.ts';
import {
  currentLoadRequest,
  recordAppliedGraph,
  recordFailedLoad,
  requestLoad,
} from '../load-request.ts';

const INIT_MODULES = new Map([
  ['\0varlock-ssr-init', 'initVarlockRuntime();'],
  ['\0virtual:varlock-client-init', 'globalThis.isReady = true;'],
]);

export interface FakeLoad {
  root: string | undefined;
  /** The environment that Vite+ requested for the load. */
  environment: string | undefined;
  /** Set when the load accepts a missing value of an item with `@dynamic=boot`. */
  allowsMissingBootValues?: true;
  /** Set when the load prints no errors, because its test project can be left out. */
  isProvisional?: true;
  /** The variables that a config set after an earlier load, if any. */
  variables?: Readonly<NodeJS.ProcessEnv>;
  /** The variables of `test.env`, if any. */
  testEnv?: Readonly<NodeJS.ProcessEnv>;
}

export interface FakeVarlock {
  integration: VarlockIntegration;
  /** Import the integration, which then loads the env as soon as Vite+ allows it. */
  importIntegration: () => VarlockIntegration;
  /** Take the env that `varlock/auto-load` loaded, as the integration does at its import. */
  adopt: (graph: LoadedEnvGraph) => void;
  /** What the next load finds. */
  graph: LoadedEnvGraph;
  /** What a load for one of these environments finds, in place of `graph`. */
  graphs: Record<string, LoadedEnvGraph>;
  /**
   * Whether a load writes its values into `process.env`. As varlock does, it
   * first sets each variable back to its value before the first load. A load that
   * fails writes only the graph, from which the test workers get their env, and so
   * does one with `@disableProcessEnvInjection`.
   */
  injectsEnv: boolean;
  error: string | undefined;
  /** Whether a load that fails prints a graph. It does not when a schema plugin ends the process. */
  printsGraph: boolean;
  loads: Array<FakeLoad>;
  /** The environment of each load that got a graph of an earlier one. */
  restored: Array<string>;
  /** The number of loads before each call of the `config` hook. */
  configured: Array<number>;
  /** What happens while the `config` hook waits for the plugins of the user. */
  duringConfigHook: (() => void | Promise<void>) | undefined;
  /** The options object of each `varlockVitePlugin()` call. */
  options: Array<VarlockPluginOptions | undefined>;
  /** Whether the integration keeps its HTML hook, which it removes for SvelteKit. */
  keepsHtmlHook: boolean;
  /** Whether an env file changed after the last load. */
  hasChangedFile: boolean;
}

export function createFakeVarlock(): FakeVarlock {
  let loadedRoot: string | undefined;
  let firstEnv: NodeJS.ProcessEnv | undefined;
  let injected: Array<string> = [];
  const realEnv = process.env;
  const setVariable = (name: string, value: string | undefined) => {
    if (process.env === realEnv) {
      vi.stubEnv(name, value);
    } else if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  };
  const inject = (graph: LoadedEnvGraph) => {
    if (!fake.injectsEnv) {
      return;
    }
    firstEnv ??= { ...process.env };
    setVariable('__VARLOCK_ENV', JSON.stringify(graph));
    if (graph.settings?.disableProcessEnvInjection) {
      return;
    }
    for (const key of injected) {
      setVariable(key, undefined);
    }
    for (const [key, value] of Object.entries(firstEnv)) {
      if (key !== '__VARLOCK_ENV') {
        setVariable(key, value);
      }
    }
    const empty = graph.settings?.injectUndefinedAsEmpty ? '' : undefined;
    for (const [key, item] of Object.entries(graph.config)) {
      setVariable(key, loadedText(item) ?? empty);
    }
    injected = Object.keys(graph.config);
  };
  const load = (root?: string) => {
    loadedRoot = root;
    fake.hasChangedFile = false;
    const request = currentLoadRequest();
    if (request?.knownGraph !== undefined) {
      requestLoad({ ...request, knownGraph: undefined });
      fake.restored.push(request.environment);
      fake.integration.varlockLoadedEnv = { ...request.knownGraph };
      fake.integration.varlockLastError = undefined;
      recordAppliedGraph(request.knownGraph, request.environment);
      inject(request.knownGraph);
      return;
    }
    fake.loads.push({
      root,
      environment: request?.environment,
      ...(request?.allowsMissingBootValues && { allowsMissingBootValues: true }),
      ...(request?.isProvisional && { isProvisional: true }),
      ...(Object.keys(request?.variables ?? {}).length > 0 && { variables: request?.variables }),
      ...(Object.keys(request?.testEnv ?? {}).length > 0 && { testEnv: request?.testEnv }),
    });
    const environment = request?.environment ?? '';
    const graph = fake.graphs[environment] ?? fake.graph;
    if (fake.error !== undefined && !fake.printsGraph) {
      fake.integration.varlockLastError = fake.error;
      recordFailedLoad(undefined, environment);
      return;
    }
    if (fake.injectsEnv) {
      setVariable('__VARLOCK_ENV', JSON.stringify(graph));
    }
    fake.integration.varlockLoadedEnv = { ...graph };
    fake.integration.varlockLastError = fake.error;
    if (fake.error === undefined) {
      recordAppliedGraph(graph, environment);
      inject(graph);
    } else {
      recordFailedLoad(graph, environment);
    }
  };
  const varlockVitePlugin = (options?: VarlockPluginOptions) => {
    fake.options.push(options);
    const main: Plugin = {
      name: 'inject-varlock-config',
      enforce: 'post',
      async config(_, { command }) {
        fake.configured.push(fake.loads.length);
        await fake.duringConfigHook?.();
        if (options?.rootDir !== loadedRoot) {
          load(options?.rootDir);
        } else if (command === 'serve') {
          fake.integration.ensureVarlockEnvFresh(loadedRoot);
        }
        vi.stubEnv(BUILD_PHASE, command === 'build' ? 'build' : undefined);
        if (!fake.keepsHtmlHook) {
          delete main.transformIndexHtml;
        }
        return { build: { rollupOptions: { external: ['cloudflare:workers'] } } };
      },
      configureServer() {},
      resolveId: (id) => (INIT_MODULES.has(id) ? id : undefined),
      load: (id) => INIT_MODULES.get(id),
      transform: (code) =>
        code.replaceAll(/\bENV\.(\w+)/g, (_, key: string) =>
          JSON.stringify(fake.integration.varlockLoadedEnv?.config[key]?.value),
        ),
      renderChunk() {},
      transformIndexHtml() {},
    };
    return [{ name: 'varlock-dev-key-lifecycle', enforce: 'pre', config() {} }, main];
  };
  const fake: FakeVarlock = {
    integration: {
      varlockLoadedEnv: undefined,
      varlockLastError: undefined,
      varlockVitePlugin,
      refreshVarlockEnv: load,
      ensureVarlockEnvFresh(root) {
        const isStale = root !== loadedRoot || fake.hasChangedFile || loadFailed(fake.integration);
        if (isStale) {
          load(root);
        }
        return isStale;
      },
    },
    importIntegration() {
      if (currentLoadRequest() !== undefined) {
        load();
      }
      return fake.integration;
    },
    adopt(graph) {
      loadedRoot = graph.basePath;
      fake.integration.varlockLoadedEnv = graph;
      recordAppliedGraph(graph, 'production');
    },
    graph: { config: {} },
    graphs: {},
    injectsEnv: false,
    error: undefined,
    printsGraph: true,
    loads: [],
    restored: [],
    configured: [],
    duringConfigHook: undefined,
    options: [],
    keepsHtmlHook: true,
    hasChangedFile: false,
  };
  return fake;
}

/** Forget what the dotenv modules keep for the process, on `globalThis`. */
export function resetProcessState(): void {
  Reflect.deleteProperty(globalThis, Symbol.for('vite-plus:dotenv-process-state'));
  Reflect.deleteProperty(globalThis, Symbol.for('vite-plus:dotenv-test-env'));
  Reflect.deleteProperty(globalThis, Symbol.for('vite-plus:dotenv-first-env'));
  Reflect.deleteProperty(process, Symbol.for('vite-plus:dotenv-first-env'));
}
