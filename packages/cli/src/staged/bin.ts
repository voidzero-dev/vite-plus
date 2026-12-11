// Runs staged linters on staged files using the lint-staged programmatic API.
// Bundled by rolldown — no runtime dependency needed in user projects.
//
// Reads the "staged" key from vite.config.ts and passes it
// to lint-staged as an explicit config object.  Exits with a warning if no
// staged config is found.
//
// We use the programmatic API instead of importing lint-staged/bin because
// lint-staged's dependency tree includes CJS modules that use require('node:events')
// etc., which breaks when bundled to ESM format by rolldown.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Options } from 'lint-staged';
import lintStaged from 'lint-staged';

import { parseStagedArgs } from '../../binding/index.js';
import { unwrapCliParseOutcome } from '../utils/cli-parse.ts';
import { errorMsg, log, printHeader } from '../utils/terminal.ts';
import { findStagedConfig } from './config.ts';
import { createStagedLogger } from './logger.ts';

const args = unwrapCliParseOutcome(parseStagedArgs(process.argv.slice(3)));
const options: Options = {};
if (process.platform === 'win32') {
  // lint-staged counts unquoted paths. Leave half of cmd.exe's 8191-character
  // limit for argument quoting and the commands expanded by package-manager shims.
  options.maxArgLength = Math.floor(8191 / 2);
}

// Leave unspecified flags to lint-staged's defaults, and preserve explicit false.
for (const flag of [
  'allowEmpty',
  'debug',
  'continueOnError',
  'failOnChanges',
  'hidePartiallyStaged',
  'hideUnstaged',
  'quiet',
  'relative',
  'revert',
  'stash',
  'verbose',
] as const) {
  const value = args[flag];
  if (value !== undefined && value !== null) {
    options[flag] = value;
  }
}

// Read "staged" from vite.config.ts and pass it as an inline config object to lint-staged.
let stagedConfig;
try {
  stagedConfig = await findStagedConfig(args.cwd ?? undefined);
} catch (error) {
  // Surface real errors (syntax errors, missing imports, etc.)
  // instead of masking them as "no config found"
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
if (stagedConfig) {
  options.config = stagedConfig;
  options.cwd = process.cwd();
} else {
  printHeader();
  errorMsg('No "staged" config found in vite.config.ts. Please add a staged config:');
  log('');
  log('  // vite.config.ts');
  log('  export default defineConfig({');
  log("    staged: { '*': 'vp check --fix' },");
  log('  });');
  process.exit(1);
}
for (const flag of ['diff', 'diffFilter'] as const) {
  const value = args[flag];
  if (value !== undefined && value !== null) {
    options[flag] = value;
  }
}
if (args.concurrent !== null && args.concurrent !== undefined) {
  options.concurrent = args.concurrent;
}

const cacheDir = mkdtempSync(join(tmpdir(), 'vp-staged-'));
process.env.VP_STAGED_CONFIG_CACHE_DIR = cacheDir;
process.once('exit', () => rmSync(cacheDir, { recursive: true, force: true }));

const success = await lintStaged(
  options,
  options.debug || options.quiet ? undefined : createStagedLogger(),
);
process.exit(success ? 0 : 1);
