// A varlock integration for specs. It loads no env: each load gives `graph`.

import type { Plugin } from 'vite';

import type { LoadedEnvGraph, VarlockIntegration, VarlockPluginOptions } from '../integration.ts';
import { currentLoadRequest, recordAppliedGraph } from '../load-request.ts';

const INIT_MODULES = new Map([
  ['\0varlock-ssr-init', 'the resolved env'],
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
  variables?: Readonly<Record<string, string>>;
}

export interface FakeVarlock {
  integration: VarlockIntegration;
  /** What the next load finds. */
  graph: LoadedEnvGraph;
  error: string | undefined;
  loads: Array<FakeLoad>;
  /** The environment of each load that got a graph of an earlier one. */
  restored: Array<string>;
  /** The options object of each `varlockVitePlugin()` call. */
  options: Array<VarlockPluginOptions | undefined>;
  /** Whether the integration keeps its HTML hook, which it removes for SvelteKit. */
  keepsHtmlHook: boolean;
  /** Whether an env file changed after the last load. */
  hasChangedFile: boolean;
}

export function createFakeVarlock(): FakeVarlock {
  let loadedRoot: string | undefined;
  const load = (root?: string) => {
    loadedRoot = root;
    fake.hasChangedFile = false;
    const request = currentLoadRequest();
    if (request?.knownGraph !== undefined) {
      fake.restored.push(request.environment);
      fake.integration.varlockLoadedEnv = { ...request.knownGraph };
      fake.integration.varlockLastError = undefined;
      return;
    }
    fake.loads.push({
      root,
      environment: request?.environment,
      ...(request?.allowsMissingBootValues && { allowsMissingBootValues: true }),
      ...(request?.isProvisional && { isProvisional: true }),
      ...(Object.keys(request?.variables ?? {}).length > 0 && { variables: request?.variables }),
    });
    fake.integration.varlockLoadedEnv = { ...fake.graph };
    fake.integration.varlockLastError = fake.error;
    if (fake.error === undefined) {
      recordAppliedGraph(fake.graph);
    }
  };
  const varlockVitePlugin = (options?: VarlockPluginOptions) => {
    fake.options.push(options);
    const main: Plugin = {
      name: 'inject-varlock-config',
      enforce: 'post',
      config() {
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
        const isStale = root !== loadedRoot || fake.hasChangedFile;
        if (isStale) {
          load(root);
        }
        return isStale;
      },
    },
    graph: { config: {} },
    error: undefined,
    loads: [],
    restored: [],
    options: [],
    keepsHtmlHook: true,
    hasChangedFile: false,
  };
  return fake;
}

/** Forget the schema of the process. It is on `globalThis`, for several copies of vite-plus. */
export function resetProcessState(): void {
  Reflect.deleteProperty(globalThis, Symbol.for('vite-plus:dotenv-process-state'));
}
