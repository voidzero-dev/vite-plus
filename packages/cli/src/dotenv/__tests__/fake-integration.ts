// A varlock integration for specs. It loads no env: each load gives `graph`.

import type { Plugin } from 'vite';

import type { LoadedEnvGraph, VarlockIntegration, VarlockPluginOptions } from '../integration.ts';
import { currentLoadRequest } from '../load-request.ts';

export interface FakeLoad {
  root: string | undefined;
  /** The environment that Vite+ requested for the load. */
  environment: string | undefined;
  /** Set when the load accepts a missing value of an item with `@dynamic=boot`. */
  allowsMissingBootValues?: true;
  /** Set when the load prints no errors, because its test project can be left out. */
  isProvisional?: true;
}

export interface FakeVarlock {
  integration: VarlockIntegration;
  /** What the next load finds. */
  graph: LoadedEnvGraph;
  error: string | undefined;
  loads: Array<FakeLoad>;
  /** The options object of each `varlockVitePlugin()` call. */
  options: Array<VarlockPluginOptions | undefined>;
  /** Whether the integration keeps its HTML hook, which it removes for SvelteKit. */
  keepsHtmlHook: boolean;
}

export function createFakeVarlock(): FakeVarlock {
  let loadedRoot: string | undefined;
  const load = (root?: string) => {
    loadedRoot = root;
    const request = currentLoadRequest();
    fake.loads.push({
      root,
      environment: request?.environment,
      ...(request?.allowsMissingBootValues && { allowsMissingBootValues: true }),
      ...(request?.isProvisional && { isProvisional: true }),
    });
    fake.integration.varlockLoadedEnv = fake.graph;
    fake.integration.varlockLastError = fake.error;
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
      resolveId: (id) => (id === '\0varlock-ssr-init' ? id : undefined),
      load: (id) => (id === '\0varlock-ssr-init' ? 'the resolved env' : undefined),
      transform() {},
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
        const isStale = root !== loadedRoot;
        if (isStale) {
          load(root);
        }
        return isStale;
      },
    },
    graph: { config: {} },
    error: undefined,
    loads: [],
    options: [],
    keepsHtmlHook: true,
  };
  return fake;
}

/** Forget the schema of the process. It is on `globalThis`, for several copies of vite-plus. */
export function resetProcessState(): void {
  Reflect.deleteProperty(globalThis, Symbol.for('vite-plus:dotenv-process-state'));
}
