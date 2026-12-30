// Runs tasks on staged files with the native staged engine (staged-core).
//
// Reads the "staged" key from vite.config.ts. The engine matches files, backs up and hides
// unstaged changes, runs the commands, stages their fixes, and restores the unstaged
// changes. JavaScript runs only the parts of the config that are functions.

import {
  cancelStaged,
  parseStagedArgs,
  runStaged,
  stagedWaitingOnJavascript,
} from '../../binding/index.js';
import { muteSlowConfigNote } from '../slow-config-note.ts';
import { unwrapCliParseOutcome } from '../utils/cli-parse.ts';
import { errorMsg, log, printHeader } from '../utils/terminal.ts';
import { findStagedConfig } from './config.ts';
import { StagedConfigError, StagedRules } from './rules.ts';

const args = unwrapCliParseOutcome(parseStagedArgs(process.argv.slice(3)));

muteSlowConfigNote(args.quiet === true);

// Read "staged" from vite.config.ts.
let stagedConfig;
try {
  stagedConfig = await findStagedConfig(args.cwd ?? undefined);
} catch (error) {
  // Surface real errors (syntax errors, missing imports, etc.)
  // instead of masking them as "no config found"
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
if (!stagedConfig) {
  printHeader();
  errorMsg('No "staged" config found in vite.config.ts. Please add a staged config:');
  log('');
  log('  // vite.config.ts');
  log('  export default defineConfig({');
  log("    staged: { '*': 'vp check --fix' },");
  log('  });');
  process.exit(1);
}

let rules: StagedRules;
try {
  rules = new StagedRules(stagedConfig);
} catch (error) {
  if (!(error instanceof StagedConfigError)) {
    throw error;
  }
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
if (!args.quiet) {
  for (const warning of rules.warnings) {
    process.stderr.write(`${warning}\n`);
  }
}

// Node.js owns signal handling here. Forward termination signals to the engine, which kills
// the tasks and restores the original state before the run ends. The engine cannot stop a
// function command or task object that never settles, so a second signal while it waits for
// one exits at once and leaves a backup in place. Otherwise the restore is already under
// way, and exiting early would orphan tasks that are still being stopped.
let signals = 0;
const onSignal = () => {
  signals += 1;
  if (signals > 1 && stagedWaitingOnJavascript()) {
    process.stderr.write(
      '✖ Stopped while a JavaScript function or task was still running. If there is a backup of the original state, `git for-each-ref refs/staged-backup/` lists it.\n',
    );
    process.exit(130);
  }
  cancelStaged();
};
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, onSignal);
}

const exitCode = await runStaged({
  // findStagedConfig changed to the config's directory, or to an explicit --cwd.
  cwd: process.cwd(),
  allowEmpty: args.allowEmpty ?? undefined,
  concurrent: args.concurrent ?? undefined,
  continueOnError: args.continueOnError ?? undefined,
  debug: args.debug ?? undefined,
  diff: args.diff ?? undefined,
  diffFilter: args.diffFilter ?? undefined,
  failOnChanges: args.failOnChanges ?? undefined,
  hidePartiallyStaged: args.hidePartiallyStaged ?? undefined,
  hideUnstaged: args.hideUnstaged ?? undefined,
  // cmd.exe limits a command line to 8191 characters. Leave half of it for argument quoting
  // and the commands that package-manager shims expand to.
  maxArgLength: process.platform === 'win32' ? Math.floor(8191 / 2) : undefined,
  quiet: args.quiet ?? undefined,
  relative: args.relative ?? undefined,
  revert: args.revert ?? undefined,
  stash: args.stash ?? undefined,
  verbose: args.verbose ?? undefined,
  rules: rules.rules,
  // Thread-safe callbacks receive an error first, like Node.js callbacks.
  resolveRule: (error, request) => {
    if (error) {
      throw error;
    }
    return rules.resolveRule(request.index, request.files, request.maxArgLength);
  },
  runTask: (error, request) => {
    if (error) {
      throw error;
    }
    return rules.runTask(request.id, request.files);
  },
});
process.exit(exitCode);
