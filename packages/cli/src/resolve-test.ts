import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { createCLI } from 'vitest/node';

import type { JsCommandContext, JsCommandResolvedResult } from '../binding/index.js';
import { DEFAULT_ENVS, resolveBundled } from './utils/constants.ts';
import { isObjectValue, isPlainObject } from './utils/json-value.ts';
import { readJsonFile } from './utils/json.ts';
import { restoreBlockingStdin } from './utils/stdio.ts';

const VITEST_SUBCOMMANDS = new Set([
  'run',
  'list',
  'doctor',
  'complete',
  'related',
  'bench',
  'watch',
  'dev',
]);

function isSubcommandCandidate(args: ReadonlyArray<string>): boolean {
  if (!args[0]?.startsWith('-') || args[0] === '-') {
    return false;
  }
  const firstMatch = args.find((arg) => arg === '--' || VITEST_SUBCOMMANDS.has(arg));
  return firstMatch !== undefined && firstMatch !== '--';
}

function hasCliParser(module: unknown): module is { createCLI: typeof createCLI } {
  return isPlainObject(module) && 'createCLI' in module && typeof module.createCLI === 'function';
}

async function skipVitestRunPrefix(
  pkgJsonPath: string,
  args: ReadonlyArray<string>,
): Promise<boolean> {
  try {
    // Resolve the parser from the runner's Vitest installation so both interpret the same options.
    const nodeEntry = createRequire(pkgJsonPath).resolve('vitest/node');
    const vitest: unknown = await import(pathToFileURL(nodeEntry).href);
    if (!hasCliParser(vitest)) {
      return false;
    }
    const cli = vitest.createCLI();
    cli.showHelpOnExit = false;
    cli.showVersionOnExit = false;
    const { options } = cli.parse(['node', 'vitest', ...args], { run: false });
    const command = cli.matchedCommand;
    if (!command || options.help || !VITEST_SUBCOMMANDS.has(cli.matchedCommandName ?? '')) {
      return false;
    }
    command.checkUnknownOptions();
    command.checkOptionValue();
    command.checkRequiredArgs();
    return true;
  } catch {
    return false;
  } finally {
    restoreBlockingStdin();
  }
}

export async function test(
  err: Error | null,
  { args }: JsCommandContext,
): Promise<JsCommandResolvedResult> {
  if (err) {
    throw err;
  }
  const pkgJsonPath = resolveBundled('vitest/package.json');
  const pkgRoot = dirname(pkgJsonPath);
  const pkgJson = readJsonFile(pkgJsonPath);
  const binRel = isObjectValue(pkgJson.bin) ? pkgJson.bin.vitest : pkgJson.bin;
  if (typeof binRel !== 'string' || !binRel) {
    throw new Error(`Could not find 'vitest' bin entry in ${pkgJsonPath}`);
  }
  const binPath = join(pkgRoot, binRel);

  return {
    binPath,
    skipVitestRunPrefix:
      isSubcommandCandidate(args) && (await skipVitestRunPrefix(pkgJsonPath, args)),
    // Pass through source map debugging environment variable if set
    envs: process.env.DEBUG_DISABLE_SOURCE_MAP
      ? {
          ...DEFAULT_ENVS,
          DEBUG_DISABLE_SOURCE_MAP: process.env.DEBUG_DISABLE_SOURCE_MAP,
        }
      : {
          ...DEFAULT_ENVS,
        },
  };
}
