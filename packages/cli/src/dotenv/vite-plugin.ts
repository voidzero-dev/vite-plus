import type { SpawnSyncReturns } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { ConfigEnv, Plugin, PluginOption, UserConfig } from 'vite';

import { CONFIG_METADATA_ENV } from '../utils/constants.ts';
import type { ModeCheck } from './schema-header.ts';
import {
  currentEnvVariable,
  modeMismatchWarning,
  setsCurrentEnv,
  unloadedModeFilesError,
} from './schema-header.ts';
import {
  DOTENV_SCHEMA_FILE,
  findVarlockPackage,
  hasDotenvSchema,
  loadedFiles,
  missingVarlockMessage,
  schemaDirectory,
  varlockVersionWarning,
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

  /**
   * How the built SSR code gets its env, passed to varlock's Vite
   * integration: `'init-only'` expects a process started by `varlock run`,
   * `'auto-load'` loads the schema when the server starts, and
   * `'resolved-env'` embeds the resolved values in the server bundle.
   * @default 'init-only'
   */
  ssrInjectMode?: 'init-only' | 'auto-load' | 'resolved-env';
}

/** An item of the env graph that the integration loaded: the fields that Vite+ reads. */
export interface LoadedEnvItem {
  value?: unknown;
  isSensitive?: boolean;
}

/** A source of the env graph, such as an env file or the directory that holds the files. */
export interface LoadedEnvSource {
  /** The path of a file source, relative to `basePath` of the graph. */
  path?: string;
  enabled?: boolean;
}

/** The env graph that the integration loaded: the fields that Vite+ reads. */
export interface LoadedEnvGraph {
  config: Record<string, LoadedEnvItem>;
  /** The errors of the load, when it found some. */
  errors?: object;
  /** The directory that varlock loaded from. */
  basePath?: string;
  sources?: Array<LoadedEnvSource>;
}

/** The options of `varlockVitePlugin()` that Vite+ sets. */
export interface VarlockPluginOptions {
  ssrInjectMode?: DotenvOptions['ssrInjectMode'];
  rootDir?: string;
}

/**
 * The parts of `@varlock/vite-integration` that Vite+ uses.
 *
 * These types are local on purpose. The declarations of the integration
 * import `varlock`, an optional peer, and a type import from the integration
 * here would put that import in the published declarations of `vite-plus`,
 * which every project loads. `varlock-types.spec.ts` compares them with the
 * types of the integration.
 */
export interface VarlockIntegration {
  /** The stderr output of the last failed load. */
  varlockLastError: string | undefined;
  varlockLoadedEnv: LoadedEnvGraph;
  varlockVitePlugin: (options?: VarlockPluginOptions) => PluginOption;
}
let varlockIntegration: Promise<VarlockIntegration> | undefined;

/**
 * Import the varlock Vite integration, which Vite+ bundles. Its import runs
 * `varlock load` through the project's varlock CLI, so it fails early with a
 * clear message when the project has no varlock. The integration copies
 * `process.env` at import and passes the copy to every CLI call, so varlock
 * telemetry is off in that copy unless the user set it.
 */
async function importVarlockIntegration(schemaRoot: string): Promise<VarlockIntegration> {
  const varlock = findVarlockPackage(schemaRoot);
  if (varlock === undefined) {
    throw new Error(missingVarlockMessage(schemaRoot));
  }
  const versionWarning = await varlockVersionWarning(varlock.version);
  if (versionWarning !== undefined) {
    // oxlint-disable-next-line no-console -- no Vite logger exists before the config resolves.
    console.warn(versionWarning);
  }
  // varlock's runtime copies `process.env` when `varlock/env` first loads.
  await import('varlock/env');
  const savedTelemetry = process.env.VARLOCK_TELEMETRY_DISABLED;
  process.env.VARLOCK_TELEMETRY_DISABLED ??= '1';
  try {
    return await import('@varlock/vite-integration');
  } finally {
    if (savedTelemetry === undefined) {
      delete process.env.VARLOCK_TELEMETRY_DISABLED;
    } else {
      process.env.VARLOCK_TELEMETRY_DISABLED = savedTelemetry;
    }
  }
}

/** One `defineConfig` call's dotenv plugins, and the schema root they load. */
interface DotenvGroup {
  schemaRoot: string;
}

/**
 * The dotenv plugin group that owns each config resolution. Vite passes the
 * same `ConfigEnv` object to every plugin's `apply` during one resolution, so
 * the first group claims it and later copies stay out. Copies appear when
 * configs compose, for example `mergeConfig(defineConfig(a), defineConfig(b))`.
 */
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
  /** Called with the merged dotenv options when the plugin applies. */
  onApply?: (options: DotenvOptions) => void;
}

/**
 * Include `plugin` only for the group that owns the resolution, and only when
 * the merged config, which `apply` receives, keeps the feature on. The plugin
 * is changed in place: copies would lose properties that other tools read.
 */
export function gateDotenvPlugin(
  plugin: Plugin,
  group: DotenvGroup,
  { enabled = () => true, claimProcess = false, onApply }: GateOptions = {},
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
    onApply?.(options);
    if (typeof original === 'function') {
      return original(config, env);
    }
    return original === undefined || original === env.command;
  };
  return plugin;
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
    return `\`varlock scan\` failed on ${target}: it found sensitive values from the env config, or it could not load the config. See its output above. If a reported value is not a secret, such as a host name, mark its item \`@public\` in ${DOTENV_SCHEMA_FILE}. To skip this check, set \`dotenv.scanBuildOutput: false\` in vite.config.ts.`;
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
        const varlock = findVarlockPackage(schemaRoot);
        if (varlock === undefined) {
          this.error(missingVarlockMessage(schemaRoot));
        }
        // Build output is usually git-ignored, which `varlock scan` skips by default.
        const result = spawnSync(
          process.execPath,
          [varlock.cli, 'scan', '--include-ignored', target],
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
 * An error of a plugin hook without stack frames: they point into the plugin
 * runner of Vite, not at the cause.
 */
function hookError(message: string): Error {
  const error = new Error(message);
  error.stack = `${error.name}: ${error.message}`;
  return error;
}

/** The name of the main plugin of `@varlock/vite-integration`. */
const VARLOCK_INTEGRATION_PLUGIN = 'inject-varlock-config';

/**
 * Stop `vp test` when the env config is invalid, and warn in `vp preview`.
 * Vite resolves both with `command: 'serve'`, and for `serve` the integration
 * only installs a dev-server error page instead of exiting. Tests that never
 * read the invalid value would pass. Preview never calls `configureServer`;
 * it serves the build output, so it starts with a warning.
 *
 * Also warn when the config adds `varlockVitePlugin()` itself, so the
 * integration runs twice.
 *
 * Also warn when varlock and Vite load the env files of different
 * environments: varlock picks `.env.[env]` files from its `@currentEnv`
 * variable, which the Vite mode does not set (see `modeMismatchWarning`).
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
  let invalidEnv: 'fail-tests' | 'warn-preview' | undefined;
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
          invalidEnv = 'warn-preview';
          modeCommand = { mode, defaultMode: 'production', command: 'preview' };
        } else if (vitest) {
          invalidEnv = 'fail-tests';
          modeCommand = { mode, defaultMode: 'test', command: 'test' };
        } else {
          invalidEnv = undefined;
          modeCommand =
            command === 'build'
              ? { mode, defaultMode: 'production', command: 'build' }
              : { mode, defaultMode: 'development', command: 'dev' };
        }
      },
    },
    configResolved(config) {
      // Like Vite, timestamp only the logs of a server, not build output.
      const timestamp = config.command === 'serve';
      const failed = state.varlockLastError !== undefined || state.varlockLoadedEnv?.errors;
      if (invalidEnv && failed) {
        if (invalidEnv === 'fail-tests') {
          throw hookError(
            'The env config failed validation, so the tests did not run. Fix the varlock errors above, or set `dotenv.schema: false` in vite.config.ts.',
          );
        }
        config.logger.warn(
          'The env config failed validation. The preview serves the existing build output; fix the varlock errors above before the next build.',
          { timestamp },
        );
      }
      const integrations = (config.plugins ?? []).filter(
        (plugin) => plugin.name === VARLOCK_INTEGRATION_PLUGIN,
      ).length;
      if (integrations > 1) {
        config.logger.warn(
          'The config adds varlockVitePlugin(), and Vite+ adds the varlock integration too, so it runs twice. Remove varlockVitePlugin() and its import (`vp migrate --full` does it), or set `dotenv: { schema: false }` to keep only yours.',
          { timestamp },
        );
      }
      if (modeCommand === undefined) {
        return;
      }
      const schemaDir = schemaDirectory(schemaRoot);
      if (schemaDir === undefined) {
        return;
      }
      const schemaFile = path.join(schemaDir, DOTENV_SCHEMA_FILE);
      if (!fs.existsSync(schemaFile)) {
        return;
      }
      const schema = fs.readFileSync(schemaFile, 'utf8');
      const variable = currentEnvVariable(schema);
      const warning = modeMismatchWarning({
        ...modeCommand,
        hasCurrentEnv: setsCurrentEnv(schema),
        currentEnvVariable: variable,
        currentEnvValue: variable === undefined ? undefined : loadedValue(state, variable),
        setInEnvironment: variable !== undefined && userEnv()[variable] !== undefined,
        envFileExists: (name) =>
          [`.env.${name}`, `.env.${name}.local`].some((file) =>
            fs.existsSync(path.join(schemaDir, file)),
          ),
      });
      if (warning !== undefined) {
        config.logger.warn(warning, { timestamp });
      }
    },
  };
}

/**
 * Fail the config resolution when the merged config sets `dotenv.schema: true`
 * and varlock loaded no file. A schema root with `varlock.loadPath` in its
 * package.json counts as a schema for the detection, but varlock exits with
 * code 0 when that directory has no `.env.schema` and no env file, so nothing
 * has validation. `vp dotenv check` fails for the same load.
 *
 * A failed load has its own report: the integration stops a build, and
 * `validationGuardPlugin` stops `vp test`.
 */
export function requireLoadedFilesPlugin(state: VarlockLoadState, schemaRoot: string): Plugin {
  return {
    name: 'vite-plus:dotenv-require-loaded-files',
    configResolved() {
      const graph = state.varlockLoadedEnv;
      if (state.varlockLastError !== undefined || graph?.errors) {
        return;
      }
      if (graph !== undefined && loadedFiles(graph, schemaRoot).length > 0) {
        return;
      }
      const directory = graph?.basePath ?? schemaRoot;
      throw hookError(
        `\`dotenv.schema\` is true, but varlock loaded no ${DOTENV_SCHEMA_FILE} or env file from ${directory}, so no value has validation. Point \`varlock.loadPath\` in package.json at the directory of the schema.`,
      );
    },
  };
}

/**
 * Keep a function `external` of the user a function. The integration's
 * `config` hook adds `cloudflare:workers` to `build.rollupOptions.external`
 * as an array, and Vite merges a function and an array into an array, which
 * Rolldown rejects. The plugin is changed in place, as in `gateDotenvPlugin`.
 */
export function keepExternalFunction(plugin: Plugin): Plugin {
  const hook = plugin.config;
  if (typeof hook !== 'function') {
    return plugin;
  }
  plugin.config = async function config(userConfig, env) {
    const result = await hook.call(this, userConfig, env);
    const added = result?.build?.rollupOptions?.external;
    const user =
      userConfig.build?.rolldownOptions?.external ?? userConfig.build?.rollupOptions?.external;
    if (!result?.build || typeof user !== 'function' || !Array.isArray(added)) {
      return result;
    }
    const ids = new Set(added.filter((entry): entry is string => typeof entry === 'string'));
    const merged: typeof user = (id, ...rest) => ids.has(id) || user(id, ...rest);
    return {
      ...result,
      build: {
        ...result.build,
        rollupOptions: { ...result.build.rollupOptions, external: merged },
      },
    };
  };
  return plugin;
}

/**
 * Stop `vp build` before it writes output when the Vite mode has env files
 * that varlock does not load (see `unloadedModeFilesError`). The `config`
 * hook runs before the integration's, which ends the process when a value
 * that only those files set is missing, so the reason comes first. `vp dev`
 * and `vp test` warn instead (`validationGuardPlugin`).
 */
export function unloadedModeFilesPlugin(schemaRoot: string): Plugin {
  return {
    name: 'vite-plus:dotenv-mode-files',
    apply: 'build',
    config: {
      order: 'pre',
      handler(_config, { mode }) {
        const schemaDir = schemaDirectory(schemaRoot);
        if (schemaDir === undefined) {
          return;
        }
        const schemaFile = path.join(schemaDir, DOTENV_SCHEMA_FILE);
        if (!fs.existsSync(schemaFile) || setsCurrentEnv(fs.readFileSync(schemaFile, 'utf8'))) {
          return;
        }
        const files = [`.env.${mode}`, `.env.${mode}.local`].filter((file) =>
          fs.existsSync(path.join(schemaDir, file)),
        );
        if (files.length > 0) {
          const error = new Error(unloadedModeFilesError(mode, files));
          // The frames point into Vite's plugin runner, not at the cause.
          error.stack = `${error.name}: ${error.message}`;
          throw error;
        }
      },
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
 * and before Vite builds `import.meta.env`. Only keys with an env prefix are
 * candidates: `MODE`, `DEV`, `PROD`, `SSR`, and `BASE_URL` come from Vite,
 * even when the schema declares an item of that name.
 */
export function clientEnvFilterPlugin(state: VarlockLoadState): Plugin {
  let removed: Array<string> = [];
  return {
    name: 'vite-plus:dotenv-client-env',
    configResolved(config) {
      const items = state.varlockLoadedEnv?.config ?? {};
      const prefixes = [config.envPrefix ?? 'VITE_'].flat();
      const candidates = Object.keys(config.env).filter((key) =>
        prefixes.some((prefix) => key.startsWith(prefix)),
      );
      const sensitive = candidates.filter((key) => items[key]?.isSensitive);
      // Vite reads `.env.[mode]` itself, also when varlock does not load it,
      // for example with `APP_ENV=staging` in a production build. varlock and
      // the shell put their values into `process.env`, which Vite prefers to
      // its files, so a key that is not there has its value from such a file
      // only, also when the schema declares it. With
      // `@disableProcessEnvInjection`, the value stays when varlock resolved
      // the same one.
      const unloaded = candidates.filter(
        (key) =>
          !sensitive.includes(key) &&
          !Object.hasOwn(process.env, key) &&
          loadedValue(state, key) !== config.env[key],
      );
      removed = [...sensitive, ...unloaded];
      for (const key of removed) {
        delete config.env[key];
      }
      const timestamp = config.command === 'serve';
      if (sensitive.length > 0) {
        config.logger.warn(
          `Removed values that varlock treats as sensitive from import.meta.env: ${sensitive.join(', ')}. A variable is sensitive when the schema marks it @sensitive, or when the schema does not declare it. Declare public VITE_* variables in .env.schema, and read sensitive ones in server code through ENV from varlock/env.`,
          { timestamp },
        );
      }
      if (unloaded.length > 0) {
        config.logger.warn(
          `Removed values from import.meta.env that come from an env file that varlock does not load, such as .env.${config.mode}: ${unloaded.join(', ')}. varlock does not validate them, and ENV does not have them. Set the values in a file that varlock loads, or select the environment of the file through @currentEnv.`,
          { timestamp },
        );
      }
    },
    // Vite copies `config.env` for `%KEY%` in HTML when it creates its HTML
    // plugin, before `configResolved`, so the removed keys are still there.
    // This hook runs before that replacement.
    transformIndexHtml: {
      order: 'pre',
      handler(html, context) {
        const used = removed.filter((key) => html.includes(`%${key}%`));
        if (used.length > 0) {
          const file = path.basename(context.filename);
          throw new Error(
            `${file} reads ${used.map((key) => `%${key}%`).join(', ')}, which Vite+ removed from import.meta.env (see the warning above), so the page would get the value anyway. Mark a value that is not a secret \`@public\` in ${DOTENV_SCHEMA_FILE}, or remove it from ${file}.`,
          );
        }
        return html;
      },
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
  varlockIntegration ??= importVarlockIntegration(group.schemaRoot);
  const integration = await varlockIntegration;
  const { getPreInjectionProcessEnv } = await import('varlock/env');
  // The integration reloads whenever `rootDir ?? config.root` differs from the
  // root it loaded. Vitest projects change `root` in ways `defineConfig` cannot
  // see, and a reload would replace the env of every project, so the
  // integration stays on the root where the schema was detected.
  // The integration reads `ssrInjectMode` when it builds the SSR init code, so
  // the option follows the merged config, which `apply` receives.
  const pluginOptions: VarlockPluginOptions = {
    rootDir: group.schemaRoot,
  };
  const varlockPlugins = flattenPlugins(integration.varlockVitePlugin(pluginOptions)).map(
    (plugin) =>
      plugin.name === VARLOCK_INTEGRATION_PLUGIN ? keepExternalFunction(plugin) : plugin,
  );
  const shared = [
    ...varlockPlugins.map((plugin) =>
      gateDotenvPlugin(plugin, group, {
        claimProcess: true,
        onApply: (options) => {
          pluginOptions.ssrInjectMode = options.ssrInjectMode;
        },
      }),
    ),
    gateDotenvPlugin(clientEnvFilterPlugin(integration), group),
    gateDotenvPlugin(requireLoadedFilesPlugin(integration, group.schemaRoot), group, {
      enabled: (options) => options.schema === true,
    }),
  ];
  if (role === 'follower') {
    return shared;
  }
  return [
    ...shared,
    gateDotenvPlugin(unloadedModeFilesPlugin(group.schemaRoot), group),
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
 *
 * `owner` is `'project'` for an independent Vitest project that found no
 * schema in its own root and has no config whose schema it can use. Vitest
 * gives a project config without `root` the directory of its file as the
 * final root, where `defineProject` did not look.
 */
export function requireSchemaPlugin(
  detectedRoot: string,
  owner: 'root' | 'project' = 'root',
): Plugin {
  return {
    name: REQUIRE_SCHEMA_PLUGIN_NAME,
    apply: (config) => config.dotenv?.schema === true,
    configResolved(config) {
      const finalRoot = path.resolve(config.root);
      const notLoaded = finalRoot !== detectedRoot && hasDotenvSchema(finalRoot);
      if (owner === 'project') {
        throw hookError(
          notLoaded
            ? `\`dotenv.schema\` is true in a test project, and ${finalRoot} has a schema, but it was not loaded. A project config looks for ${DOTENV_SCHEMA_FILE} in its own \`root\`, or else in the working directory (${detectedRoot}). Set \`root: import.meta.dirname\` in the config of the project.`
            : `\`dotenv.schema\` is true in a test project, but ${finalRoot} has no ${DOTENV_SCHEMA_FILE} and its package.json sets no \`varlock.loadPath\`, and no other config loaded a schema that the project can use. Run \`vp dotenv init\` in ${finalRoot} or in the workspace root.`,
        );
      }
      if (notLoaded) {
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
 * The plugins that load the schema of an independent Vitest project, or none.
 * `enclosingSchemaRoot` is the schema of the root config that declares an
 * inline project. A `defineProject` file is loaded after the root config has
 * claimed its schema, so it uses the process-wide owner.
 *
 * A project that sets its own `root` looks for a schema there, and so does a
 * project that no config before it loaded a schema for, such as a
 * `defineProject` file that `vp test` runs alone. Such a schema loads as for
 * a root config, and fails like one when the process has loaded another.
 *
 * A project that finds no schema and has none to use loads nothing. With
 * `dotenv.schema: true`, it fails like a root config.
 */
export function dotenvProjectPlugins(
  config: UserConfig,
  enclosingSchemaRoot?: string,
): Array<PluginOption> {
  if (process.env[CONFIG_METADATA_ENV] === '1' || config.dotenv?.schema === false) {
    return [];
  }
  const owner = enclosingSchemaRoot ?? integrationOwner();
  const own =
    config.root !== undefined || owner === undefined ? detectSchemaRoot(config) : undefined;
  if (own !== undefined && own !== owner) {
    return [lazyDotenvEntry({ schemaRoot: own }, 'root')];
  }
  if (owner !== undefined) {
    return [lazyDotenvEntry({ schemaRoot: owner }, 'follower')];
  }
  return config.dotenv?.schema === true
    ? [requireSchemaPlugin(path.resolve(config.root ?? process.cwd()), 'project')]
    : [];
}
