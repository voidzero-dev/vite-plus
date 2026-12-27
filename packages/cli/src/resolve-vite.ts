import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { cac } from 'cac';

import type { JsCommandContext, JsCommandResolvedResult } from '../binding/index.js';
import { findSharedUpstreamVite, resolveCore } from './resolve-core.ts';
import { DEFAULT_ENVS } from './utils/constants.ts';
import { isObjectValue } from './utils/json-value.ts';
import { readJsonFile } from './utils/json.ts';

export function resolveViteRoot({ cwd, args }: Pick<JsCommandContext, 'cwd' | 'args'>): string {
  const cli = cac();
  const command = cli.command('[root]').allowUnknownOptions();
  // Match Vite's boolean options so cac does not consume the following root
  // as an option value. Other Vite options accept a required or optional value.
  for (const flag of [
    '--bypass-lock',
    '--clearScreen',
    '--cors',
    '--strictPort',
    '--force',
    '--experimentalBundle',
    '--emptyOutDir',
    '-w, --watch',
    '--app',
    '-h, --help',
    '-v, --version',
  ]) {
    command.option(flag, '');
  }
  const parsed = cli.parse(['node', 'vite', ...args], { run: false });
  return resolve(cwd, parsed.args[0] ?? '.');
}

function resolveUpstreamViteBin(packageJsonPath: string): string {
  const { bin } = readJsonFile(packageJsonPath);
  const entry = isObjectValue(bin) ? bin.vite : bin;
  if (typeof entry !== 'string') {
    throw new TypeError(`Expected a \`vite\` bin entry in ${packageJsonPath}`);
  }
  return join(dirname(packageJsonPath), entry);
}

/**
 * Resolve the bundled Vite CLI. With `useProjectVite`, resolve the public CLI
 * of an upstream Vite that replaces the core.
 */
export function resolveViteBin(
  root: string,
  useProjectVite: boolean,
  modulePath = import.meta.url,
): string {
  const upstream = useProjectVite ? findSharedUpstreamVite(root, modulePath) : undefined;
  // Start through Vite's bin script, as `vite` does; see packages/core/BUNDLING.md.
  const binPath =
    upstream === undefined
      ? join(dirname(dirname(resolveCore(root, modulePath, useProjectVite))), 'bin', 'vite.js')
      : resolveUpstreamViteBin(upstream);
  if (!existsSync(binPath)) {
    throw new Error(`Could not find the Vite CLI at ${binPath}. Run \`vp install\`.`);
  }
  return binPath;
}

/** Resolve the Vite CLI for dev, build, and preview from the selected project root. */
export async function vite(
  err: Error | null,
  context: JsCommandContext,
): Promise<JsCommandResolvedResult> {
  if (err) {
    throw err;
  }
  const binPath = resolveViteBin(resolveViteRoot(context), context.useProjectVite);

  const envs = process.env.DEBUG_DISABLE_SOURCE_MAP
    ? { ...DEFAULT_ENVS, DEBUG_DISABLE_SOURCE_MAP: process.env.DEBUG_DISABLE_SOURCE_MAP }
    : { ...DEFAULT_ENVS };
  return { binPath, envs };
}
