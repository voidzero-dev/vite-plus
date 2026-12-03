import type { SpawnSyncReturns } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type {
  varlockLastError,
  varlockLoadedEnv,
  varlockVitePlugin,
} from '@varlock/vite-integration';
import type { ConfigEnv, Plugin, PluginOption, UserConfig } from 'vite';

import { CONFIG_METADATA_ENV } from '../utils/constants.ts';
import { pkgRoot } from '../utils/path.ts';
import { setVarlockIntegrationEnv } from './integration.ts';
import type { ModeCheck } from './schema-header.ts';
import {
  currentEnvVariable,
  followsViteMode,
  modeMismatchWarning,
  VITE_MODE_ENV,
} from './schema-header.ts';
import {
  DOTENV_SCHEMA_FILE,
  hasDotenvSchema,
  resolveVarlockCli,
  withVarlockDefaults,
} from './varlock.ts';

export interface DotenvOptions {
  /**
   * Load and validate `.env.schema` in `vp dev`, `vp build`, `vp preview`, and
   * `vp test`. `'auto'` loads it when the project root has `.env.schema` or
   * its `package.json` sets `varlock.loadPath`.
   * @default 'auto'
   */
  schema?: boolean | 'auto';

  /**
   * Fail `vp build` when a sensitive value appears in the client output.
   * @default true
   */
  scanBuildOutput?: boolean;
}

const VITE_PLUS_DOTENV = 'vite-plus/dotenv';
const VARLOCK_IMPORT = /^(?:varlock(?:\/|$)|vite-plus\/dotenv$)/;

/** Resolving from vite-plus's own manifest reaches its direct dependencies under pnpm. */
const VITE_PLUS_ANCHOR = path.join(pkgRoot, 'package.json');

/** The parts of `@varlock/vite-integration` that Vite+ uses. */
interface VarlockIntegration {
  varlockLastError: typeof varlockLastError;
  varlockLoadedEnv: typeof varlockLoadedEnv;
  varlockVitePlugin: typeof varlockVitePlugin;
}
let varlockIntegration: Promise<VarlockIntegration> | undefined;

/**
 * Import the varlock Vite integration with the environment it needs (see
 * `setVarlockIntegrationEnv`). A config file that reads `ENV` from
 * `vite-plus/dotenv` may have loaded it already (`dotenv-node.ts`).
 */
async function importVarlockIntegration(): Promise<VarlockIntegration> {
  await import('varlock/env');
  const restoreEnv = setVarlockIntegrationEnv();
  try {
    return await import('@varlock/vite-integration');
  } finally {
    restoreEnv();
  }
}

/**
 * The dotenv plugin group that owns each config resolution. Vite passes the
 * same `ConfigEnv` object to every plugin's `apply` during one resolution, so
 * the first group claims it and later copies stay out. Copies appear when
 * configs compose, for example `mergeConfig(defineConfig(a), defineConfig(b))`.
 */
/** One `defineConfig` call's dotenv plugins, and the schema root they load. */
interface DotenvGroup {
  schemaRoot: string;
}

const resolutionOwners = new WeakMap<ConfigEnv, DotenvGroup>();

function schemaConflict(first: string, second: string): Error {
  return new Error(
    `Two configs in one vp process load different ${DOTENV_SCHEMA_FILE} files: ${first} and ${second}. varlock keeps one loaded env per process, so the second would replace the values of the first. Use one schema at the workspace root (it can \`@import\` package files), or run vp separately in each package.`,
  );
}

/**
 * The first group to reach a resolution owns it. A later group with the same
 * schema root is a copy from composed configs and stays out. A later group
 * with another schema root comes from merged configs that detected different
 * schemas, as in `mergeConfig(defineConfig(base), defineConfig(app))`, and the
 * resolution fails instead of silently using the first schema.
 */
function claimResolution(env: ConfigEnv, group: DotenvGroup): boolean {
  const owner = resolutionOwners.get(env);
  if (owner === undefined) {
    resolutionOwners.set(env, group);
    return true;
  }
  if (owner === group) {
    return true;
  }
  if (owner.schemaRoot !== group.schemaRoot) {
    throw schemaConflict(owner.schemaRoot, group.schemaRoot);
  }
  return false;
}

/**
 * The schema root that the integration has loaded in this process.
 *
 * The integration keeps one loaded env in module state, and varlock's runtime
 * env lives in `process.env` and on `globalThis`, so one process can hold one
 * schema root. Kept on `globalThis`, so every vite-plus copy in the process
 * sees the same owner.
 */
const INTEGRATION_OWNER = Symbol.for('vite-plus:dotenv-integration-owner');

function integrationOwner(): string | undefined {
  const owner: unknown = Object.getOwnPropertyDescriptor(globalThis, INTEGRATION_OWNER)?.value;
  return typeof owner === 'string' ? owner : undefined;
}

/**
 * Claim the integration for `schemaRoot`. A config that Vite or Vitest
 * evaluates again (a dev restart, or Vitest loading the parent config for an
 * inline project) has the same schema root. A config with a different schema
 * root would mix the two schemas' values, so the resolution fails.
 */
function claimIntegration(schemaRoot: string): void {
  const owner = integrationOwner();
  if (owner === undefined) {
    Reflect.set(globalThis, INTEGRATION_OWNER, schemaRoot);
    return;
  }
  if (owner !== schemaRoot) {
    throw schemaConflict(owner, schemaRoot);
  }
}

interface GateOptions {
  /** Whether the merged dotenv options keep this plugin on. */
  enabled?: (options: DotenvOptions) => boolean;
  /** Claim the process-wide schema root when the plugin applies. */
  claimProcess?: boolean;
}

/**
 * Include `plugin` only for the group that owns the resolution, and only when
 * the merged config, which `apply` receives, keeps the feature on. The plugin
 * is changed in place: copies would lose properties that other tools read.
 */
export function gateDotenvPlugin(
  plugin: Plugin,
  group: DotenvGroup,
  { enabled = () => true, claimProcess = false }: GateOptions = {},
): Plugin {
  const original = plugin.apply;
  plugin.apply = (config, env) => {
    const options = config.dotenv ?? {};
    if (options.schema === false || !enabled(options) || !claimResolution(env, group)) {
      return false;
    }
    if (claimProcess) {
      claimIntegration(group.schemaRoot);
    }
    if (typeof original === 'function') {
      return original(config, env);
    }
    return original === undefined || original === env.command;
  };
  return plugin;
}

/**
 * Resolve `varlock`, `varlock/*`, and `vite-plus/dotenv` to the varlock that
 * vite-plus depends on, not from the importer.
 *
 * - The integration's SSR init code and user code that follows the varlock
 *   docs import `varlock/env`, which a pnpm project cannot resolve when only
 *   vite-plus depends on varlock.
 * - `vite-plus/dotenv` re-exports `varlock/env`. Resolving it to the same module
 *   keeps one varlock runtime per environment, the one that the SSR init code
 *   initializes.
 * - Server environments externalize dependencies and resolve them again from
 *   the importer at run time, which skips this hook. varlock is therefore
 *   bundled (`noExternal`) in server environments, so the server output does
 *   not import it at run time.
 */
export function varlockResolvePlugin(): Plugin {
  return {
    name: 'vite-plus:dotenv-resolve',
    enforce: 'pre',
    configEnvironment(name, config) {
      if (name === 'client' || config.consumer === 'client') {
        return undefined;
      }
      return { resolve: { noExternal: ['varlock'] } };
    },
    resolveId: {
      filter: { id: VARLOCK_IMPORT },
      handler(source, _importer, options) {
        const target = source === VITE_PLUS_DOTENV ? 'varlock/env' : source;
        return this.resolve(target, VITE_PLUS_ANCHOR, { ...options, skipSelf: true });
      },
    },
  };
}

export function scanFailureMessage(
  result: Pick<SpawnSyncReturns<Buffer>, 'status' | 'signal' | 'error'>,
  target: string,
): string | undefined {
  if (result.error) {
    return `Could not run \`varlock scan\` on ${target}: ${result.error.message}`;
  }
  if (result.signal) {
    return `\`varlock scan\` on ${target} was stopped by ${result.signal}.`;
  }
  if (result.status !== 0) {
    return `\`varlock scan\` failed on ${target}: it found sensitive values from the env config, or it could not load the config. See its output above. To skip this check, set \`dotenv.scanBuildOutput: false\` in vite.config.ts.`;
  }
  return undefined;
}

/**
 * `varlock scan` resolves the schema from its working directory, so it runs in
 * the schema root, which can differ from the Vite root.
 */
function scanBuildOutputPlugin(schemaRoot: string): Plugin {
  return {
    name: 'vite-plus:dotenv-scan-build-output',
    apply: 'build',
    // Server bundles may legitimately embed resolved env (varlock's
    // `resolved-env` SSR mode), so only client output is scanned.
    applyToEnvironment: (environment) => environment.config.consumer === 'client',
    writeBundle: {
      order: 'post',
      sequential: true,
      handler(outputOptions) {
        const outDir =
          outputOptions.dir ?? (outputOptions.file ? path.dirname(outputOptions.file) : undefined);
        if (!outDir) {
          return;
        }
        const target = path.relative(schemaRoot, outDir) || '.';
        // Build output is usually git-ignored, which `varlock scan` skips by default.
        const result = spawnSync(
          process.execPath,
          [resolveVarlockCli(), 'scan', '--include-ignored', target],
          { cwd: schemaRoot, env: withVarlockDefaults(process.env), stdio: 'inherit' },
        );
        const message = scanFailureMessage(result, target);
        if (message) {
          this.error(message);
        }
      },
    },
  };
}

/** The integration's exported load state: live bindings of its last load. */
interface VarlockLoadState {
  varlockLastError: VarlockIntegration['varlockLastError'];
  /** Undefined when no load has printed JSON yet. */
  varlockLoadedEnv: VarlockIntegration['varlockLoadedEnv'] | undefined;
}

/** The resolved value of `variable`, as text. */
function loadedValue(state: VarlockLoadState, variable: string): string | undefined {
  const value: unknown = state.varlockLoadedEnv?.config[variable]?.value;
  if (typeof value === 'string') {
    return value;
  }
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined;
}

/**
 * Stop `vp test` and `vp preview` when the env config is invalid. Vite
 * resolves both with `command: 'serve'`, and for `serve` the integration only
 * installs a dev-server error page instead of exiting. Preview never calls
 * `configureServer`, and tests that never read the invalid value would pass.
 *
 * Also warn when the Vite mode does not select the varlock environment:
 * varlock picks `.env.[env]` files from its `@currentEnv` variable, and its
 * values override Vite's `.env.[mode]` files (see `modeMismatchWarning`).
 * `userEnv` returns the environment before varlock added resolved values.
 *
 * The checks run in `configResolved`, after the integration's `config` hook
 * has loaded the schema. `configureVitest` would not run for a root config
 * that only lists file-based projects, because Vitest calls it for runnable
 * projects only.
 */
export function validationGuardPlugin(
  state: VarlockLoadState,
  schemaRoot: string,
  userEnv: () => NodeJS.ProcessEnv = () => process.env,
): Plugin {
  let blocked: 'tests' | 'preview' | undefined;
  let modeCommand: Pick<ModeCheck, 'mode' | 'defaultMode' | 'command'> | undefined;
  return {
    name: 'vite-plus:dotenv-validation',
    config: {
      order: 'post',
      handler(config, { command, isPreview, mode }) {
        // Vitest adds this environment before post config hooks; `vp dev` keeps
        // the integration's error page instead.
        const vitest = command === 'serve' && config.environments?.['__vitest__'] !== undefined;
        if (isPreview) {
          blocked = 'preview';
          modeCommand = { mode, defaultMode: 'production', command: 'preview' };
        } else if (vitest) {
          blocked = 'tests';
          modeCommand = { mode, defaultMode: 'test', command: 'test' };
        } else {
          blocked = undefined;
          modeCommand =
            command === 'build'
              ? { mode, defaultMode: 'production', command: 'build' }
              : { mode, defaultMode: 'development', command: 'dev' };
        }
      },
    },
    configResolved(config) {
      const loaded = state.varlockLoadedEnv as { errors?: unknown } | undefined;
      if (blocked && (state.varlockLastError !== undefined || loaded?.errors)) {
        const outcome = blocked === 'tests' ? 'the tests did not run' : 'the preview did not start';
        throw new Error(
          `The env config failed validation, so ${outcome}. Fix the varlock errors above, or set \`dotenv.schema: false\` in vite.config.ts.`,
        );
      }
      if (modeCommand === undefined) {
        return;
      }
      // A schema at `varlock.loadPath` is not read here, so its header is unknown.
      const schemaFile = path.join(schemaRoot, DOTENV_SCHEMA_FILE);
      if (!fs.existsSync(schemaFile)) {
        return;
      }
      const schema = fs.readFileSync(schemaFile, 'utf8');
      const variable = currentEnvVariable(schema);
      const { mode } = modeCommand;
      const warning = modeMismatchWarning({
        ...modeCommand,
        currentEnvVariable: variable,
        currentEnvValue: variable === undefined ? undefined : loadedValue(state, variable),
        followsMode: followsViteMode(schema),
        modeFileExists: [`.env.${mode}`, `.env.${mode}.local`].some((file) =>
          fs.existsSync(path.join(schemaRoot, file)),
        ),
        setInEnvironment: variable !== undefined && userEnv()[variable] !== undefined,
        viteModeValue: userEnv()[VITE_MODE_ENV],
      });
      if (warning !== undefined) {
        config.logger.warn(warning, { timestamp: true });
      }
    },
  };
}

/**
 * Remove sensitive values from Vite's client env.
 *
 * varlock writes every resolved value into `process.env`, sensitive ones
 * included, and Vite's `loadEnv` copies each `process.env` key with an env
 * prefix (`VITE_`) into `config.env`, which becomes `import.meta.env` in the
 * browser. A value that only varlock knows, such as a decrypted or
 * secret-manager value, would then reach client code in `vp dev`. The keys are
 * removed in `configResolved`, after the integration has loaded the schema
 * and before Vite builds `import.meta.env`.
 */
export function clientEnvFilterPlugin(state: VarlockLoadState): Plugin {
  return {
    name: 'vite-plus:dotenv-client-env',
    configResolved(config) {
      const items = state.varlockLoadedEnv?.config ?? {};
      const removed = Object.keys(items).filter(
        (key) => items[key]?.isSensitive && Object.hasOwn(config.env, key),
      );
      for (const key of removed) {
        delete config.env[key];
      }
      if (removed.length > 0) {
        config.logger.warn(
          `Removed values that varlock treats as sensitive from import.meta.env: ${removed.join(', ')}. A variable is sensitive when the schema marks it @sensitive, or when the schema does not declare it. Declare public VITE_* variables in .env.schema, and read sensitive ones in server code through ENV from vite-plus/dotenv.`,
          { timestamp: true },
        );
      }
    },
  };
}

/**
 * `root` loads the schema for a root config. `follower` reuses the loaded
 * schema in an independent Vitest project (a `defineProject` file or an
 * `extends: false` project), which has its own Vite server without the root
 * plugins: it gets the resolver, the `ENV` transforms, and the client env
 * filter. Validation and the build-output scan stay with the root.
 */
function isPlugin(value: unknown): value is Plugin {
  return (
    typeof value === 'object' && value !== null && 'name' in value && typeof value.name === 'string'
  );
}

/** The plugins in a nested plugin list. The integration returns no promises. */
function flattenPlugins(option: unknown): Array<Plugin> {
  if (Array.isArray(option)) {
    return option.flatMap((item: unknown) => flattenPlugins(item));
  }
  return isPlugin(option) ? [option] : [];
}

type GroupRole = 'root' | 'follower';

async function loadDotenvPlugins(
  group: DotenvGroup,
  role: GroupRole,
): Promise<Array<PluginOption>> {
  // Importing the integration runs `varlock load` at once, so import it only
  // when a schema is present.
  varlockIntegration ??= importVarlockIntegration();
  const integration = await varlockIntegration;
  const { getPreInjectionProcessEnv } = await import('varlock/env');
  // The integration reloads whenever `rootDir ?? config.root` differs from the
  // root it loaded. Vitest projects change `root` in ways `defineConfig` cannot
  // see, and a reload would replace the env of every project, so the
  // integration stays on the root where the schema was detected.
  const varlockPlugins = flattenPlugins(
    integration.varlockVitePlugin({ rootDir: group.schemaRoot }),
  );
  const shared = [
    gateDotenvPlugin(varlockResolvePlugin(), group),
    ...varlockPlugins.map((plugin) => gateDotenvPlugin(plugin, group, { claimProcess: true })),
    gateDotenvPlugin(clientEnvFilterPlugin(integration), group),
  ];
  if (role === 'follower') {
    return shared;
  }
  return [
    ...shared,
    gateDotenvPlugin(
      validationGuardPlugin(integration, group.schemaRoot, getPreInjectionProcessEnv),
      group,
    ),
    gateDotenvPlugin(scanBuildOutputPlugin(group.schemaRoot), group, {
      enabled: (options) => options.scanBuildOutput !== false,
    }),
  ];
}

const DOTENV_ENTRY = Symbol.for('vite-plus:dotenv-entry');
const REQUIRE_SCHEMA_PLUGIN_NAME = 'vite-plus:dotenv-require-schema';

/**
 * A plugin entry that starts loading only when Vite awaits it. `defineConfig`
 * strips older entries (`isDotenvEntry`) before it decides, so a config that
 * an outer `defineConfig` disables, as in
 * `defineConfig(mergeConfig(defineConfig(base), { dotenv: { schema: false } }))`,
 * never imports the integration.
 */
function lazyDotenvEntry(group: DotenvGroup, role: GroupRole): PluginOption {
  let loading: Promise<Array<PluginOption>> | undefined;
  const load = () => (loading ??= loadDotenvPlugins(group, role));
  // A promise in shape only: the import starts when Vite awaits the entry.
  const entry: Promise<Array<PluginOption>> & { [DOTENV_ENTRY]: true } = {
    [DOTENV_ENTRY]: true,
    [Symbol.toStringTag]: 'Promise',
    // oxlint-disable-next-line unicorn/no-thenable -- Vite awaits plugin entries; a thenable defers the import until then.
    then: (onFulfilled, onRejected) => load().then(onFulfilled, onRejected),
    catch: (onRejected) => load().catch(onRejected),
    finally: (onFinally) => load().finally(onFinally),
  };
  return entry;
}

/** Whether `plugin` was added by `dotenvPlugins` for an earlier config. */
export function isDotenvEntry(plugin: unknown): boolean {
  if (typeof plugin !== 'object' || plugin === null) {
    return false;
  }
  return DOTENV_ENTRY in plugin || ('name' in plugin && plugin.name === REQUIRE_SCHEMA_PLUGIN_NAME);
}

/**
 * Fail the config resolution when the merged config sets `dotenv.schema: true`
 * and no schema was loaded.
 *
 * `defineConfig` runs before Vite applies a root given on the command line
 * (`vp build app`), so the error checks the final root and says so when only
 * that root has a schema. Vite awaits plugin promises before it calls
 * `apply`, so the check must not be a rejected promise, or a later
 * `dotenv.schema: false` could not win.
 */
export function requireSchemaPlugin(detectedRoot: string): Plugin {
  return {
    name: REQUIRE_SCHEMA_PLUGIN_NAME,
    apply: (config) => config.dotenv?.schema === true,
    configResolved(config) {
      const finalRoot = path.resolve(config.root);
      if (finalRoot !== detectedRoot && hasDotenvSchema(finalRoot)) {
        throw new Error(
          `\`dotenv.schema\` is true, and ${finalRoot} has a schema, but it was not loaded. Vite+ looks for ${DOTENV_SCHEMA_FILE} in the \`root\` of vite.config.ts or the working directory (${detectedRoot}), not in a root given on the command line. Run vp from ${finalRoot}, or use \`vp -C <dir> <command>\`.`,
        );
      }
      throw new Error(
        `\`dotenv.schema\` is true, but ${finalRoot} has no ${DOTENV_SCHEMA_FILE} and its package.json sets no \`varlock.loadPath\`. Run \`vp dotenv init\` to create one.`,
      );
    },
  };
}

/**
 * The schema root that a root config loads, or `undefined` when it loads none.
 *
 * Detection uses the config's `root` or the working directory. A root given on
 * the command line (`vp dev ./app`) is applied later by Vite and is not seen.
 */
export function detectSchemaRoot(config: UserConfig): string | undefined {
  if (process.env[CONFIG_METADATA_ENV] === '1' || config.dotenv?.schema === false) {
    return undefined;
  }
  const root = path.resolve(config.root ?? process.cwd());
  return hasDotenvSchema(root) ? root : undefined;
}

/** The plugins that load `.env.schema` for a root Vite config, or none. */
export function dotenvPlugins(config: UserConfig): Array<PluginOption> {
  if (process.env[CONFIG_METADATA_ENV] === '1' || config.dotenv?.schema === false) {
    return [];
  }
  const schemaRoot = detectSchemaRoot(config);
  if (schemaRoot === undefined) {
    return config.dotenv?.schema === true
      ? [requireSchemaPlugin(path.resolve(config.root ?? process.cwd()))]
      : [];
  }
  return [lazyDotenvEntry({ schemaRoot }, 'root')];
}

/**
 * The plugins that reuse a loaded schema in an independent Vitest project, or
 * none. `enclosingSchemaRoot` is the schema of the root config that declares
 * an inline project. A `defineProject` file is loaded after the root config
 * has claimed its schema, so it uses the process-wide owner.
 */
export function dotenvProjectPlugins(
  config: UserConfig,
  enclosingSchemaRoot?: string,
): Array<PluginOption> {
  if (process.env[CONFIG_METADATA_ENV] === '1' || config.dotenv?.schema === false) {
    return [];
  }
  const schemaRoot = enclosingSchemaRoot ?? integrationOwner();
  return schemaRoot === undefined ? [] : [lazyDotenvEntry({ schemaRoot }, 'follower')];
}
