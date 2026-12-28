import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isatty } from 'node:tty';

import { onExit } from 'signal-exit';

import { shouldPrintVitePlusHeader } from '../binding/index.js';
import { parseJsonObject } from './utils/json-value.ts';
import { formatDuration, noteMsg } from './utils/terminal.ts';

const THRESHOLD_MS = 500;
const DOCS_URL =
  'https://viteplus.dev/guide/troubleshooting#slow-config-loading-caused-by-heavy-plugins';

/**
 * Set for the tool that a command starts, because the tool loads the config. With `1` the
 * tool prints the note. A path is the file that receives the time instead: `vp check`
 * parses the output of its tools, and prints one note for all of them.
 */
export const SLOW_CONFIG_NOTE_ENV = 'VP_SLOW_CONFIG_NOTE';

// Commands that only read settings, by the process that loads the config. `vp dev`,
// `vp build`, `vp preview` and `vp test` need the plugins, so the advice does not help them.
const LOADED_BY_CLI = new Set(['check', 'run', 'staged']);
const LOADED_BY_TOOL = new Set(['fmt', 'format', 'lint', 'pack']);

// Options that leave only errors or data in the output.
const QUIET_OPTIONS: Record<string, RegExp> = {
  // `--format` selects the module format in `vp pack`.
  lint: /^(?:-f|--format(?:=|$)|--print-config$)/,
  fmt: /^--list-different$/,
  format: /^--list-different$/,
};

let enabled = false;
let muted = false;
// `vp staged` changes the working directory while it looks for its config.
let startDir = '';
let activeLoads = 0;
let startedAt = 0;
let files: Array<string> = [];
let slowest: { durationMs: number; files: Array<string> } | undefined;

function canPrint(command: string, args: ReadonlyArray<string>): boolean {
  // `vp run` can start many commands and replays their output from its cache.
  const { CI, VP_CLI_TEST, VP_RUN } = process.env;
  if (CI !== undefined || VP_CLI_TEST !== undefined || VP_RUN !== undefined) {
    return false;
  }
  // Git hooks and editors can keep the terminal for the output and use a pipe for stdin.
  if (!isatty(0) || !process.stderr.isTTY || !shouldPrintVitePlusHeader()) {
    return false;
  }
  return !args.some(
    (arg) => ['--json', '--quiet', '--silent'].includes(arg) || QUIET_OPTIONS[command]?.test(arg),
  );
}

/**
 * Prepare the note for one `vp` command. Returns the variables for the tool that the
 * command starts, if that tool loads the config.
 */
export function initSlowConfigNote(args: ReadonlyArray<string>): Record<string, string> {
  // Only the tool of this command reads the variable, not a nested `vp`.
  delete process.env[SLOW_CONFIG_NOTE_ENV];
  const [command, ...rest] = args;
  if (LOADED_BY_CLI.has(command) && canPrint(command, rest)) {
    if (command !== 'check') {
      enable(printSlowConfigNote);
      return {};
    }
    const reportFile = path.join(tmpdir(), `vp-config-load-${randomUUID()}.jsonl`);
    enable(() => {
      readReports(reportFile);
      printSlowConfigNote();
    });
    // Also after a signal, which skips the listener above.
    onExit(() => {
      try {
        rmSync(reportFile, { force: true });
      } catch {
        // Cleanup is best effort.
      }
    });
    return { [SLOW_CONFIG_NOTE_ENV]: reportFile };
  }
  if (LOADED_BY_TOOL.has(command) && canPrint(command, rest)) {
    return { [SLOW_CONFIG_NOTE_ENV]: '1' };
  }
  return {};
}

function enable(onProcessExit: () => void): void {
  enabled = true;
  startDir = process.cwd();
  process.once('exit', onProcessExit);
}

/**
 * For options that a command parses itself: `vp staged` accepts `-qr`, and `vp pack` knows
 * its log level only after it has read the config.
 */
export function muteSlowConfigNote(value: boolean): void {
  muted = value;
}

/**
 * Measure one evaluation of a config file. Loads that overlap share one measurement,
 * because each of them also waits for the others.
 */
export async function measureConfigLoad<T>(file: string, load: () => Promise<T>): Promise<T> {
  const request = process.env[SLOW_CONFIG_NOTE_ENV];
  if (request) {
    // Processes that the config starts must not inherit the request.
    delete process.env[SLOW_CONFIG_NOTE_ENV];
    enable(request === '1' ? printSlowConfigNote : () => writeReport(request));
  }
  if (!enabled) {
    return load();
  }
  if (activeLoads === 0) {
    startedAt = performance.now();
    files = [];
  }
  activeLoads += 1;
  files.push(file);
  try {
    return await load();
  } finally {
    activeLoads -= 1;
    if (activeLoads === 0) {
      const durationMs = Math.round(performance.now() - startedAt);
      if (durationMs > (slowest?.durationMs ?? THRESHOLD_MS)) {
        slowest = { durationMs, files };
      }
    }
  }
}

function writeReport(file: string): void {
  if (slowest) {
    try {
      appendFileSync(file, `${JSON.stringify(slowest)}\n`, { mode: 0o600 });
    } catch {
      // The command works without the note.
    }
  }
}

function readReports(file: string): void {
  try {
    for (const line of readFileSync(file, 'utf8').trim().split('\n')) {
      const load = parseJsonObject(line);
      if (
        typeof load.durationMs === 'number' &&
        load.durationMs > (slowest?.durationMs ?? THRESHOLD_MS) &&
        Array.isArray(load.files) &&
        load.files.every((name) => typeof name === 'string')
      ) {
        slowest = { durationMs: load.durationMs, files: load.files };
      }
    }
  } catch {
    // No file: no tool had a slow load.
  }
}

function printSlowConfigNote(): void {
  if (!slowest || muted) {
    return;
  }
  const name =
    slowest.files.length === 1
      ? `\`${path.relative(startDir, slowest.files[0])}\``
      : `${slowest.files.length} Vite config files`;
  noteMsg(`Loading ${name} took ${formatDuration(slowest.durationMs)}. See ${DOCS_URL}`);
}
