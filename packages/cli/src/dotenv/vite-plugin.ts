import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Plugin, PluginOption, UserConfig } from 'vite';

import { CONFIG_METADATA_ENV } from '../utils/constants.ts';
import { findPackageRoot, resolveVarlockCli, withVarlockDefaults } from './varlock.ts';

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

export const DOTENV_SCHEMA_FILE = '.env.schema';

const VARLOCK_IMPORT = /^varlock(?:\/|$)/;

export function hasDotenvSchema(root: string): boolean {
  if (fs.existsSync(path.join(root, DOTENV_SCHEMA_FILE))) {
    return true;
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
    return Boolean(manifest?.varlock?.loadPath);
  } catch {
    return false;
  }
}

/**
 * The bin directory that the package manager links for the dependencies of
 * `packageRoot`. pnpm creates it inside the package; hoisting installs (npm,
 * Bun) put the bin in the project's `node_modules/.bin` instead.
 */
export function findDependencyBinDir(
  packageRoot: string,
  bin: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const dir = path.join(packageRoot, 'node_modules', '.bin');
  return fs.existsSync(path.join(dir, platform === 'win32' ? `${bin}.cmd` : bin)) ? dir : undefined;
}

export function prependPathEntry(
  env: NodeJS.ProcessEnv,
  dir: string,
  delimiter: string = path.delimiter,
): void {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  const entries = (env[key] ?? '').split(delimiter).filter(Boolean);
  if (!entries.includes(dir)) {
    env[key] = [dir, ...entries].join(delimiter);
  }
}

/**
 * The varlock Vite integration runs the varlock CLI that it finds in
 * `node_modules/.bin` above the project root, then on PATH. Under pnpm, a
 * dependency of vite-plus has no link there, so put vite-plus's own bin
 * directory on PATH before the integration loads.
 */
function prepareVarlockProcessEnv(modulePath: string): void {
  process.env.VARLOCK_TELEMETRY_DISABLED ??= '1';
  const vitePlusRoot = findPackageRoot(modulePath, 'vite-plus');
  const binDir = vitePlusRoot && findDependencyBinDir(vitePlusRoot, 'varlock');
  if (binDir) {
    prependPathEntry(process.env, binDir);
  }
}

/**
 * Resolve `varlock` and `varlock/*` from vite-plus, not from the importer.
 * The integration's SSR init code and user code that follows the varlock docs
 * import `varlock/env`, which a pnpm project cannot resolve when only
 * vite-plus depends on varlock. One copy also keeps `ENV` and the plugin state
 * together.
 */
function varlockResolvePlugin(anchor: string): Plugin {
  return {
    name: 'vite-plus:dotenv-resolve',
    enforce: 'pre',
    resolveId: {
      filter: { id: VARLOCK_IMPORT },
      handler(source, importer, options) {
        if (importer === anchor) {
          return null;
        }
        return this.resolve(source, anchor, { ...options, skipSelf: true });
      },
    },
  };
}

function scanBuildOutputPlugin(): Plugin {
  let root = process.cwd();
  return {
    name: 'vite-plus:dotenv-scan-build-output',
    apply: 'build',
    // Server bundles may legitimately embed resolved env (varlock's
    // `resolved-env` SSR mode), so only client output is scanned.
    applyToEnvironment: (environment) => environment.config.consumer === 'client',
    configResolved(config) {
      root = config.root;
    },
    writeBundle: {
      order: 'post',
      sequential: true,
      handler(outputOptions) {
        const outDir =
          outputOptions.dir ?? (outputOptions.file ? path.dirname(outputOptions.file) : undefined);
        if (!outDir) {
          return;
        }
        const target = path.relative(root, outDir) || '.';
        // Build output is usually git-ignored, which `varlock scan` skips by default.
        const result = spawnSync(
          process.execPath,
          [resolveVarlockCli(), 'scan', '--include-ignored', target],
          { cwd: root, env: withVarlockDefaults(process.env), stdio: 'inherit' },
        );
        if (result.status !== 0) {
          this.error(
            `Sensitive values from the env config were found in ${target}. Remove them from client code, or set \`dotenv.scanBuildOutput: false\` in vite.config.ts.`,
          );
        }
      },
    },
  };
}

async function loadDotenvPlugins(
  root: string,
  schemaFound: boolean,
  options: DotenvOptions,
): Promise<PluginOption[]> {
  if (!schemaFound) {
    throw new Error(
      `\`dotenv.schema\` is true, but ${root} has no ${DOTENV_SCHEMA_FILE} and its package.json sets no \`varlock.loadPath\`. Run \`vp dotenv init\` to create one.`,
    );
  }
  const modulePath = fileURLToPath(import.meta.url);
  prepareVarlockProcessEnv(modulePath);
  // Importing the integration runs `varlock load` at once, so import it only
  // when a schema is present.
  const { varlockVitePlugin } = await import('@varlock/vite-integration');
  return [
    varlockResolvePlugin(modulePath),
    varlockVitePlugin(),
    ...(options.scanBuildOutput === false ? [] : [scanBuildOutputPlugin()]),
  ];
}

/**
 * The plugins that load `.env.schema` for a root Vite config, or none.
 *
 * `vp dev ./app` sets the root on the command line, which a config file cannot
 * see. Detection then uses the config's `root` or the working directory.
 */
export function dotenvPlugins(config: UserConfig): PluginOption[] {
  if (process.env[CONFIG_METADATA_ENV] === '1') {
    return [];
  }
  const options = config.dotenv ?? {};
  const schema = options.schema ?? 'auto';
  if (schema === false) {
    return [];
  }
  const root = path.resolve(config.root ?? process.cwd());
  const schemaFound = hasDotenvSchema(root);
  if (!schemaFound && schema === 'auto') {
    return [];
  }
  return [loadDotenvPlugins(root, schemaFound, options)];
}
