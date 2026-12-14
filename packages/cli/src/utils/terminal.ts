import { styleText } from 'node:util';

import { shouldPrintVitePlusHeader, vitePlusHeader } from '../../binding/index.js';

export function log(message: string) {
  /* oxlint-disable-next-line no-console */
  console.log(message);
}

/**
 * Emit the Vite+ banner (header line + trailing blank line) to stdout.
 * Gating (non-TTY, git hooks) lives in `shouldPrintVitePlusHeader` on the
 * Rust side so both CLIs stay in sync.
 */
export function printHeader() {
  if (!shouldPrintVitePlusHeader()) {
    return;
  }
  log(vitePlusHeader());
  log('');
}

export function accent(text: string) {
  return styleText('blue', text);
}

export function muted(text: string) {
  return styleText('gray', text);
}

export function success(text: string) {
  return styleText('green', text);
}

export function error(text: string) {
  return styleText('red', text);
}

export function formatDuration(durationMs: number) {
  if (durationMs < 1000) {
    return `${Math.max(1, durationMs)}ms`;
  }
  const durationSeconds = durationMs / 1000;
  if (durationSeconds < 10) {
    return `${durationSeconds.toFixed(1)}s`;
  }
  return `${Math.round(durationSeconds)}s`;
}

// Standard message prefix functions matching the Rust CLI convention.
// pass goes to stdout (results); note/warn/error go to stderr (diagnostics).

export function passMsg(msg: string) {
  log(`${styleText(['blueBright', 'bold'], 'pass:')} ${msg}`);
}

export function noteMsg(msg: string): void {
  console.error(styleText(['dim', 'bold'], 'note:'), msg);
}

export function warnMsg(msg: string) {
  console.error(styleText(['yellow', 'bold'], 'warn:'), msg);
}

export function errorMsg(msg: string) {
  console.error(styleText(['red', 'bold'], 'error:'), msg);
}
