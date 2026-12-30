import { constants } from 'node:os';

/** The exit code for how a child ended, as a shell gives it: 128 + the signal. */
export function exitCodeFromClose(code: number | null, signal: NodeJS.Signals | null) {
  if (code !== null) {
    return code;
  }
  const signalNumber = signal && constants.signals[signal];
  return signalNumber ? 128 + signalNumber : 1;
}
