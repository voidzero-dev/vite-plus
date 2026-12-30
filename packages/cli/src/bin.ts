/**
 * Unified entry point for both the local CLI (via bin/vp) and the global CLI (via Rust vp binary).
 *
 * Global commands (create, migrate, sync-versions, config, hooks, staged, --version) are handled by tsdown-bundled modules.
 * All other commands are delegated to the Rust core through NAPI bindings, which
 * uses JavaScript tool resolver functions to locate tool binaries.
 *
 * When called from the global CLI, the Rust binary resolves the project's local
 * vite-plus installation using oxc_resolver and runs its dist/bin.js directly.
 * If no local installation is found, this global dist/bin.js is used as fallback.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';

import { getEnv } from '@voidzero-dev/vite-task-client';

import type { InProcessCommand, JsNearestConfigContext } from '../binding/index.js';
import {
  ensureBlockingStdio,
  restoreTerminalTitle,
  restoreTerminalTitleOnSignal,
  run,
  setTerminalTitle,
} from '../binding/index.js';
import { maybePrintCommandHelp } from './help.ts';
import { applyToolInitConfigToViteConfig, inspectInitCommand } from './init-config.ts';
import type { LoadUserConfigResult } from './load-user-config.ts';
import { doc } from './resolve-doc.ts';
import { fmt } from './resolve-fmt.ts';
import { lint } from './resolve-lint.ts';
import { pack } from './resolve-pack.ts';
import { test } from './resolve-test.ts';
import { resolveViteRoot, vite } from './resolve-vite.ts';
import { initSlowConfigNote } from './slow-config-note.ts';
import { errorMessage } from './utils/error.ts';
import { globalCliFixedDir, invocationDir } from './utils/invocation-dir.ts';
import { restoreBlockingStdin, setBlocking } from './utils/stdio.ts';
import { accent, errorMsg, log, noteMsg } from './utils/terminal.ts';
import { CREATE_DLX, setUserAgent } from './utils/user-agent.ts';

setUserAgent();

// A nested vp command starts its own invocation.
delete process.env.VP_CONFIG_SNAPSHOT_FILE;
let checkRootFile: string | undefined;
let checkRootEntry: string | undefined;
let checkSnapshotFile: string | undefined;

function checkTool(resolve: typeof lint) {
  return async () => {
    const tool = await resolve();
    Object.assign(tool.envs, slowConfigNoteEnvs);
    if (checkSnapshotFile) {
      tool.envs.VP_CONFIG_SNAPSHOT_FILE = checkSnapshotFile;
    }
    return tool;
  };
}

// Node.js sets O_NONBLOCK when pipe-backed stdio is first accessed. Materialize
// the output streams before restoring the blocking semantics expected by Rust.
const { stdout, stderr } = process;
ensureBlockingStdio();

// Load config code only when Rust needs the JavaScript fallback.
async function loadCliConfig(
  command: 'check' | 'run',
  err: Error | null,
  context: { cwd: string; noFmt?: boolean },
): Promise<string> {
  if (err) {
    throw err;
  }
  const { cwd, noFmt } = context;
  const { resolveConfigFields } = await import('./resolve-vite-config.js');
  const result: LoadUserConfigResult | undefined = await resolveConfigFields(command, cwd, noFmt);
  const config = JSON.stringify({ configFile: result?.path, ...result?.config });
  if (command === 'check' && result) {
    const { serializeConfig, writeCheckSnapshot } = await import('./config-snapshot.ts');
    const skipFmt = noFmt || result.config.check?.fmt === false;
    checkRootFile = result.path;
    checkRootEntry = serializeConfig({ result, fields: skipFmt ? ['lint'] : ['lint', 'fmt'] });
    checkSnapshotFile = checkRootEntry && writeCheckSnapshot([checkRootEntry], process.cwd());
  }
  // Rust can spawn tasks as soon as this promise settles.
  restoreBlockingStdin();
  return config;
}

async function shareNearestConfig(
  err: Error | null,
  context: JsNearestConfigContext,
): Promise<undefined> {
  if (err) {
    throw err;
  }
  const { evaluateNearestConfig } = await import('./check-package-config.ts');
  const entry = await evaluateNearestConfig(context, checkRootFile);
  if (entry) {
    const { writeCheckSnapshot } = await import('./config-snapshot.ts');
    const entries = checkRootEntry ? [checkRootEntry, entry] : [entry];
    checkSnapshotFile = writeCheckSnapshot(entries, context.cwd) ?? checkSnapshotFile;
  }
  restoreBlockingStdin();
  return undefined;
}

function restoreTitleOnSignal(event: string | symbol): void {
  if ((event === 'SIGINT' || event === 'SIGTERM') && process.listenerCount(event) === 0) {
    restoreTerminalTitleOnSignal(event);
  }
}

/** Show the package around `directory` and the command in the terminal title until the end. */
function showTerminalTitle(directory: string): void {
  if (!isMainThread || !setTerminalTitle(directory, args)) {
    return;
  }
  process.on('exit', restoreTerminalTitle);
  // These signals can end Node.js without an `exit` event. That includes a signal that Vite or
  // a preload sends again after its cleanup, so wait until no JavaScript listens for it.
  restoreTitleOnSignal('SIGINT');
  restoreTitleOnSignal('SIGTERM');
  process.on('removeListener', restoreTitleOnSignal);
}

/**
 * Run Vite, Vitest, or the pack entry in this process, as its own command
 * would run. The launcher's process ID is then the tool's, so a signal to it
 * reaches the tool, and Node.js options such as `--inspect` or `--cpu-prof`
 * cover the tool.
 */
async function runInProcess(command: InProcessCommand): Promise<void> {
  Object.assign(process.env, command.env);
  process.chdir(command.cwd);
  // Change the array in place. Vitest's parser keeps the array that it finds at
  // import, and `resolve-test.ts` can import the parser before this call.
  process.argv.splice(0, process.argv.length, process.execPath, command.entry, ...command.args);
  // The tool writes through this process's stdio, where pipe writes block. Let
  // them queue for a server, so a slow reader cannot stall it. The other tools
  // exit right after they report an error, and the exit would drop a queued report.
  if (process.platform !== 'win32' && command.queueOutput) {
    for (const stream of [stdout, stderr]) {
      if (!stream.isTTY) {
        setBlocking(stream, false);
      }
    }
  }
  // Vite checks Node's bytesWritten before clearing the startup screen.
  // A note written directly by Rust is invisible to that check.
  if (command.note) {
    noteMsg(command.note);
  }
  const isVite = ['build', 'dev', 'preview'].includes(args[0]);
  showTerminalTitle(
    isVite ? resolveViteRoot({ cwd: command.cwd, args: command.args.slice(1) }) : command.cwd,
  );
  await import(pathToFileURL(command.entry).href);
}

// Parse command line arguments
let args = process.argv.slice(2);
let explicitChdir = globalCliFixedDir;

// Global `-C <dir>` flag: run as if vp was started in <dir>. The global Rust
// CLI parses this itself and spawns bin.js with the target cwd already set;
// this branch covers direct local-bin invocations (`pnpm exec vp -C <dir> ...`).
// Accepts `-C dir`, `-Cdir`, and `-C=dir`, matching the clap grammar.
if (args[0]?.startsWith('-C')) {
  explicitChdir = true;
  const inline = args[0].length > 2;
  const dir = inline ? args[0].slice(args[0][2] === '=' ? 3 : 2) : args[1];
  if (!dir) {
    errorMsg('-C requires a directory argument');
    process.exit(1);
  }
  const target = path.resolve(dir);
  // chdir is the single validation point: a pre-check stat can itself throw
  // (EACCES on a parent, ELOOP), while chdir reports every failure mode
  // through one catchable path.
  try {
    process.chdir(target);
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      errorMsg(`directory not found: ${dir}`);
    } else {
      errorMsg(`cannot change directory to ${dir}: ${errorMessage(error)}`);
    }
    process.exit(1);
  }
  if (process.platform !== 'win32') {
    // Keep the POSIX PWD in sync, like a real `cd`.
    process.env.PWD = target;
  }
  args = args.slice(inline ? 1 : 2);
  process.argv = process.argv.slice(0, 2).concat(args);
}

// `vpr` is shorthand for `vp run`: the bin/vpr shim imports this file
// unchanged (argv0 tells them apart, like the Rust shim dispatch), and the
// rewrite happens here, after -C consumption, so `vpr -C <dir> <task>`
// orders itself correctly by construction.
if (path.basename(process.argv[1] ?? '') === 'vpr') {
  args = ['run', ...args];
  process.argv = process.argv.slice(0, 2).concat(args);
}

// Strip the private marker before dlx parses its arguments.
const isCreateDlx = args[0] === CREATE_DLX && args[1] === 'dlx';
if (isCreateDlx) {
  process.argv.splice(2, 1);
  args = process.argv.slice(2);
}
if (args[0] === 'create' || isCreateDlx) {
  setUserAgent('create');
}

// The list the Rust CLI parses: after the -C and vpr rewrites above (both
// are consumed/settled here), before the help transform below (the Rust CLI
// applies `help [command]` itself and needs the untransformed list to tell
// `vp help fmt` apart from `vp fmt --help`).
const rustCliArgs = args;

// Transform `vp help [command]` into `vp [command] --help`
if (args[0] === 'help' && args[1]) {
  args = [args[1], '--help', ...args.slice(2)];
  process.argv = process.argv.slice(0, 2).concat(args);
}

const command = args[0];
const slowConfigNoteEnvs = initSlowConfigNote(args);

// A cached task does not see this variable, because it selects the Vite that the
// task runs. Request it from `vp run`, which then adds its value to the cache key.
// A nested `vp run` also needs it for its own tasks.
if (['build', 'dev', 'preview', 'run'].includes(command)) {
  const useProjectVite = process.env.VP_USE_PROJECT_VITE ?? getEnv('VP_USE_PROJECT_VITE');
  if (useProjectVite !== undefined) {
    process.env.VP_USE_PROJECT_VITE = useProjectVite;
  }
}

const cliDistDir = import.meta.dirname;
const vitePlusPackagePath = path.dirname(cliDistDir);

if (maybePrintCommandHelp(args)) {
  // Help is rendered by the local CLI so it matches the installed toolchain.
} else if (command === 'create') {
  await import('./create/bin.js');
} else if (command === 'migrate') {
  await import('./migration/bin.js');
} else if (command === 'sync-versions') {
  await import('./sync-versions/bin.js');
} else if (command === 'config') {
  await import('./config/bin.js');
} else if (command === 'hooks') {
  await import('./hooks/bin.js');
} else if (command === '--version' || command === '-V') {
  await import('./version.js');
} else if (command === 'staged') {
  await import('./staged/bin.js');
} else {
  // All other commands — delegate to Rust core via NAPI binding
  let inProcessCommand: InProcessCommand | undefined;
  try {
    const initInspection = inspectInitCommand(command, args.slice(1));
    if (initInspection.handled && initInspection.viteConfigPathWithExistingKey) {
      log(
        `Skipped initialization: '${accent(initInspection.configKey)}' already exists in '${accent(path.basename(initInspection.viteConfigPathWithExistingKey))}'.`,
      );
      process.exit(0);
    }

    if (command === 'run') {
      showTerminalTitle(process.cwd());
    }
    const result = await run({
      nodeExecPath: process.execPath,
      lint: checkTool(lint),
      pack: async (err, context) => {
        const tool = await pack(err, context);
        Object.assign(tool.envs, slowConfigNoteEnvs);
        return tool;
      },
      fmt: checkTool(fmt),
      vite,
      test,
      doc,
      toolchainManifestPath: path.join(cliDistDir, 'toolchain.json'),
      vitePlusPackagePath,
      resolveCheckConfig: (err, context) => loadCliConfig('check', err, context),
      shareNearestConfig,
      resolveUniversalViteConfig: (err, cwd) => loadCliConfig('run', err, { cwd }),
      nodeVersion: process.version,
      explicitChdir,
      invocationDir,
      // A Worker cannot change the working directory, so it keeps the tool in a
      // child process. Rust decides which command can run in this process.
      inProcess: isMainThread,
      args: rustCliArgs,
    });

    inProcessCommand = result.inProcessCommand;
    let finalExitCode = result.exitCode;
    if (finalExitCode === 0) {
      try {
        const init = await applyToolInitConfigToViteConfig(initInspection);
        if (init.action === 'added') {
          log(
            `Added '${accent(init.configKey)}' to '${accent(path.basename(init.viteConfigPath))}'.`,
          );
        }
        if (init.action === 'skipped-existing') {
          log(
            `Skipped initialization: '${accent(init.configKey)}' already exists in '${accent(path.basename(init.viteConfigPath))}'.`,
          );
        }
      } catch (error) {
        console.error('[Vite+] Failed to initialize config in vite.config.ts:', error);
        finalExitCode = 1;
      }
    }

    if (!inProcessCommand) {
      process.exit(finalExitCode);
    }
  } catch (error) {
    errorMsg(errorMessage(error));
    process.exit(1);
  }
  // The tool exits by itself, with its own exit code. Do not catch its errors:
  // Node.js then reports them as it does when the tool runs directly.
  await runInProcess(inProcessCommand);
}
