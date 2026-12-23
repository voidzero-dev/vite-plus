import { isDeepStrictEqual } from 'node:util';

import type {
  DepsConfig,
  DtsOptions as TsdownDtsOptions,
  Format,
  InlineConfig as TsdownInlineConfig,
  ResolvedConfig,
  TsdownHandle,
  TsdownPlugin,
  UserConfig as TsdownUserConfig,
  UserConfigFnContext as TsdownUserConfigFnContext,
  WithEnabled,
} from 'tsdown';
import { build as tsdownBuild, defineConfig as tsdownDefineConfig } from 'tsdown';
import { resolveUserConfig as resolveTsdownConfig } from 'tsdown/internal';

// oxlint-disable-next-line import/export -- Explicit compatibility exports take precedence over tsdown's star export.
export * from 'tsdown';

// Keep the two integration APIs that vite-plus/pack exposed before tsdown 1.0.
export { buildWithConfigs } from 'tsdown/internal';

type TscOptions = NonNullable<TsdownDtsOptions['tsc']>;

export interface DtsOptions extends TsdownDtsOptions {
  /** @deprecated Use dtsOnly. */
  dtsInput?: boolean;
  /** @deprecated Use dtsOnly. */
  emitDtsOnly?: boolean;
  /** @deprecated Use tsc.build. */
  build?: TscOptions['build'];
  /** @deprecated Use tsc.incremental. Omit the option to inherit from tsconfig. */
  incremental?: TscOptions['incremental'];
  /** @deprecated Use tsc.parallel. */
  parallel?: TscOptions['parallel'];
  /** @deprecated Use tsc.eager. */
  eager?: TscOptions['eager'];
  /** @deprecated Use tsc.newContext. */
  newContext?: TscOptions['newContext'];
  /** @deprecated Use tsc.vue. */
  vue?: TscOptions['vue'];
}

export interface UserConfig extends TsdownUserConfig {
  /** @deprecated Remove true. For false, set outputOptions.exports to 'named' and dts.cjsDefault to false. */
  cjsDefault?: boolean;
  /** @deprecated Use deps.neverBundle. */
  external?: Exclude<DepsConfig['neverBundle'], true>;
  /** @deprecated Use deps.alwaysBundle. */
  noExternal?: DepsConfig['alwaysBundle'];
  dts?: WithEnabled<DtsOptions>;
  format?:
    | Format
    | Array<Format>
    | Partial<Record<Format, Omit<UserConfig, 'format' | 'workspace'>>>;
}

export type InlineConfig = Omit<TsdownInlineConfig, keyof TsdownUserConfig> & UserConfig;

// Callbacks that return only legacy options have no fields in common with tsdown's UserConfig.
export interface UserConfigFnContext extends TsdownUserConfigFnContext {
  rootConfig?: UserConfig;
}

type Awaitable<T> = T | Promise<T>;

export type UserConfigFn = (
  inlineConfig: InlineConfig,
  context: UserConfigFnContext,
) => Awaitable<UserConfig | Array<UserConfig>>;

export type UserConfigExport = Awaitable<UserConfig | Array<UserConfig> | UserConfigFn>;

export const defineConfig: {
  (options: UserConfig): UserConfig;
  (options: Array<UserConfig>): Array<UserConfig>;
  (options: UserConfigFn): UserConfigFn;
  (options: UserConfigExport): UserConfigExport;
} = tsdownDefineConfig;

function isSet(value: unknown) {
  return value !== undefined && value !== null;
}

const tscKeys = ['build', 'incremental', 'parallel', 'eager', 'newContext', 'vue'] as const;

// Run after tsdown merges format overrides. A plain object rewrite before
// resolution would miss conflicts between the base config and an override.
const legacyOptions: TsdownPlugin = {
  name: 'vite-plus:legacy-pack-options',
  tsdownConfig(config: UserConfig) {
    const { external, noExternal, deps, dts } = config;
    if (isSet(external) || isSet(noExternal)) {
      if (isSet(external) && isSet(deps?.neverBundle)) {
        throw new TypeError('Cannot use both `external` and `deps.neverBundle`.');
      }
      if (isSet(noExternal) && isSet(deps?.alwaysBundle)) {
        throw new TypeError('Cannot use both `noExternal` and `deps.alwaysBundle`.');
      }
      config.deps = {
        ...deps,
        neverBundle: external ?? deps?.neverBundle,
        alwaysBundle: noExternal ?? deps?.alwaysBundle,
      };
    }
    if (!dts || typeof dts !== 'object') {
      return;
    }

    const dtsOnly = dts.dtsInput || dts.emitDtsOnly ? true : dts.dtsOnly;
    let tsc: TscOptions | undefined;
    for (const key of tscKeys) {
      const value = dts[key];
      if (value === undefined) {
        continue;
      }
      if (dts.tsc?.[key] !== undefined && !isDeepStrictEqual(value, dts.tsc[key])) {
        throw new TypeError(`Conflicting values for dts.${key} and dts.tsc.${key}.`);
      }
      // The old incremental: false inherited the tsconfig setting.
      if (key !== 'incremental' || value) {
        tsc ??= { ...dts.tsc };
        Object.assign(tsc, { [key]: value });
      }
    }
    if (tsc || dtsOnly !== dts.dtsOnly) {
      config.dts = { ...dts, dtsOnly, tsc: tsc ?? dts.tsc };
    }
  },
  tsdownConfigResolved(
    config: ResolvedConfig & Pick<UserConfig, 'cjsDefault' | 'external' | 'noExternal'>,
  ) {
    const { cjsDefault, external, noExternal, logger, outputOptions } = config;
    if (cjsDefault === false) {
      logger.warnOnce(
        "`cjsDefault` is deprecated. Use `outputOptions.exports: 'named'` and `dts.cjsDefault: false` instead.",
      );
      // The old option set the defaults before user overrides and callbacks ran.
      config.outputOptions =
        typeof outputOptions === 'function'
          ? (options, format, context) => {
              options.exports = 'named';
              return outputOptions(options, format, context);
            }
          : { ...outputOptions, exports: outputOptions?.exports ?? 'named' };
      // Wait for tsdown to infer whether the project emits declarations.
      if (config.dts && !isSet(config.dts.cjsDefault)) {
        config.dts = { ...config.dts, cjsDefault: false };
      }
    } else if (cjsDefault === true) {
      logger.warnOnce('`cjsDefault` is deprecated. Remove it to use the default behavior.');
    }
    if (isSet(external)) {
      logger.warnOnce('`external` is deprecated. Use `deps.neverBundle` instead.');
    }
    if (isSet(noExternal)) {
      logger.warnOnce('`noExternal` is deprecated. Use `deps.alwaysBundle` instead.');
    }
    const dts: DtsOptions | false = config.dts;
    if (dts) {
      for (const key of ['dtsInput', 'emitDtsOnly', ...tscKeys] as const) {
        if (key === 'incremental' && dts.incremental === false) {
          logger.warnOnce(
            '`dts.incremental: false` is deprecated. Omit it to inherit the tsconfig setting.',
          );
          continue;
        }
        if (dts[key] !== undefined) {
          const replacement =
            key === 'dtsInput' || key === 'emitDtsOnly' ? 'dtsOnly' : `tsc.${key}`;
          logger.warnOnce(`\`dts.${key}\` is deprecated. Use \`dts.${replacement}\` instead.`);
        }
      }
    }
  },
};

export function build(config: InlineConfig = {}): Promise<TsdownHandle> {
  return tsdownBuild({ ...config, plugins: [config.plugins, legacyOptions] });
}

export function resolveUserConfig(
  config: UserConfig,
  inlineConfig: InlineConfig,
  configDeps: Set<string>,
  runBuild?: Parameters<typeof resolveTsdownConfig>[3],
): Promise<Array<ResolvedConfig>> {
  return resolveTsdownConfig(
    { ...config, plugins: [config.plugins, legacyOptions] },
    inlineConfig,
    configDeps,
    runBuild,
  );
}
