import path from 'node:path';

import { shouldPrintTip } from '../binding/index.js';
import { formatDuration, noteMsg } from './utils/terminal.ts';

const THRESHOLD_MS = 500;
const DOCS_URL =
  'https://viteplus.dev/guide/troubleshooting#slow-config-loading-caused-by-heavy-plugins';

/** Set for the tool that a command starts, if the tool loads the config and prints the note. */
export const SLOW_CONFIG_NOTE_ENV = 'VP_SLOW_CONFIG_NOTE';

// Commands that only read settings, by the process that loads the config. `vp dev`,
// `vp build`, `vp preview` and `vp test` need the plugins, so the advice does not help them.
const LOADED_BY_CLI = new Set(['check', 'run', 'staged']);
const LOADED_BY_TOOL = new Set(['fmt', 'format', 'lint', 'pack']);

let enabled = false;
let muted = false;
// `vp staged` changes the working directory while it looks for its config.
let startDir = '';
let activeLoads = 0;
let startedAt = 0;
let files: Array<string> = [];
let slowest: { durationMs: number; files: Array<string> } | undefined;

/**
 * Prepare the note for one `vp` command. Returns the variables for the tool that the
 * command starts, if that tool loads the config.
 */
export function initSlowConfigNote(args: ReadonlyArray<string>): Record<string, string> {
  // Only the tool of this command reads the variable, not a nested `vp`.
  delete process.env[SLOW_CONFIG_NOTE_ENV];
  const [command, ...rest] = args;
  if (LOADED_BY_CLI.has(command) && shouldPrintTip(command, rest)) {
    enable();
    return {};
  }
  if (LOADED_BY_TOOL.has(command) && shouldPrintTip(command, rest)) {
    return { [SLOW_CONFIG_NOTE_ENV]: '1' };
  }
  return {};
}

function enable(): void {
  enabled = true;
  startDir = process.cwd();
  process.once('exit', printSlowConfigNote);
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
  if (process.env[SLOW_CONFIG_NOTE_ENV]) {
    // Processes that the config starts must not inherit the request.
    delete process.env[SLOW_CONFIG_NOTE_ENV];
    enable();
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
      recordConfigLoad(files, Math.round(performance.now() - startedAt));
    }
  }
}

/** Use this directly for a config that another process loaded for this command. */
export function recordConfigLoad(loaded: Array<string>, durationMs: number): void {
  if (durationMs > (slowest?.durationMs ?? THRESHOLD_MS)) {
    slowest = { durationMs, files: loaded };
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
