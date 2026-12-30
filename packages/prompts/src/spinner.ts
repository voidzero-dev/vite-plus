import readline from 'node:readline';
import type { Writable } from 'node:stream';

import { getColumns, isAccessible, settings } from '@clack/core';
import stringWidth from 'fast-string-width';
import { wrapAnsi } from 'fast-wrap-ansi';
import color from 'picocolors';
import { cursor, erase } from 'sisteransi';

import type { CommonOptions } from './common.js';
import {
  getGuide,
  isTTY,
  completeColor,
  isCI as isCIFn,
  S_BAR,
  S_STEP_CANCEL,
  S_STEP_ERROR,
  S_STEP_SUBMIT,
  unicode,
} from './common.js';

export interface SpinnerOptions extends CommonOptions {
  indicator?: 'dots' | 'timer';
  onCancel?: () => void;
  cancelMessage?: string;
  errorMessage?: string;
  frames?: Array<string>;
  delay?: number;
  styleFrame?: (frame: string) => string;
}

export interface SpinnerResult {
  start(msg?: string): void;
  pause(): void;
  resume(msg?: string): void;
  stop(msg?: string): void;
  cancel(msg?: string): void;
  error(msg?: string): void;
  message(msg?: string): void;
  clear(): void;
  readonly isCancelled: boolean;
}

const defaultStyleFn: SpinnerOptions['styleFrame'] = color.blue;

const removeTrailingDots = (msg: string): string => {
  return msg.replace(/\.+$/, '');
};

const formatTimer = (durationMs: number): string => {
  const duration = durationMs / 1000;
  const min = Math.floor(duration / 60);
  const secs = Math.floor(duration % 60);
  return color.gray(min > 0 ? `(${min}m ${secs}s)` : `(${secs}s)`);
};

const PROCESS_SIGNALS = ['SIGINT', 'SIGTERM'] as const;
type ProcessSignal = (typeof PROCESS_SIGNALS)[number];

const spinnerSignalListeners = new Set<unknown>();

// Windows has no signals, so exit with the matching status there.
const endBySignal = (signal: ProcessSignal, pid: number): void => {
  if (process.platform === 'win32') {
    process.exit(signal === 'SIGINT' ? 130 : 143);
  } else {
    process.kill(pid, signal);
  }
};

// clack's block() exits with 0 on Ctrl+C. This copy reports Ctrl+C and ignores other keys.
const holdInput = (output: Writable, onInterrupt: () => void): (() => void) => {
  // First, so that the input is not held if the output throws.
  output.write(cursor.hide);
  const input = process.stdin;
  const rl = readline.createInterface({ input, output, prompt: '', tabSize: 1 });
  readline.emitKeypressEvents(input, rl);
  if (input.isTTY) {
    input.setRawMode(true);
  }
  const onKeypress = (_char: string | undefined, { name, sequence }: readline.Key): void => {
    if (sequence === '\u0003') {
      onInterrupt();
      return;
    }
    // Erase the echoed key.
    const [dx, dy] = name === 'return' ? [0, -1] : [-1, 0];
    readline.moveCursor(output, dx, dy);
    readline.clearLine(output, 1);
  };
  input.on('keypress', onKeypress);
  return () => {
    input.off('keypress', onKeypress);
    // Windows keeps raw mode: https://github.com/bombshell-dev/clack/issues/176
    if (input.isTTY && process.platform !== 'win32') {
      input.setRawMode(false);
    }
    // @ts-expect-error https://github.com/nodejs/node/issues/31762#issuecomment-1441223907
    rl.terminal = false;
    rl.close();
    // Last, so that the input is released even if the output throws.
    output.write(cursor.show);
  };
};

// Active spinners in start order. Only the first one holds the input, so that
// each Ctrl+C is reported once. The next one takes over when it stops.
const inputHolds: Array<() => () => void> = [];
let releaseInput: (() => void) | undefined;

const blockInput = (output: Writable, onInterrupt: () => void): (() => void) => {
  const hold = () => holdInput(output, onInterrupt);
  releaseInput ??= hold();
  inputHolds.push(hold);
  return () => {
    const index = inputHolds.indexOf(hold);
    if (index === -1) {
      return;
    }
    inputHolds.splice(index, 1);
    if (index === 0) {
      const release = releaseInput;
      releaseInput = undefined;
      try {
        release?.();
      } finally {
        releaseInput = inputHolds[0]?.();
      }
    }
  };
};

export const spinner = ({
  indicator = 'dots',
  onCancel,
  output = process.stdout,
  cancelMessage,
  errorMessage,
  frames = unicode ? ['◒', '◐', '◓', '◑'] : ['•', 'o', 'O', '0'],
  delay = unicode ? 80 : 120,
  signal,
  ...opts
}: SpinnerOptions = {}): SpinnerResult => {
  const isCI = isCIFn() || !isTTY(output) || isAccessible(opts.accessible);

  let unblock: (() => void) | undefined;
  let loop: NodeJS.Timeout;
  let isSpinnerActive = false;
  let isCancelled = false;
  /* oxlint-disable no-underscore-dangle */
  let _message = '';
  let previousRows = 0;
  let _origin: number = performance.now();
  let _elapsedMs = 0;
  /* oxlint-enable no-underscore-dangle */
  const columns = getColumns(output);
  const styleFn = opts?.styleFrame ?? defaultStyleFn;

  const getElapsedMs = () => {
    if (!isSpinnerActive) {
      return _elapsedMs;
    }
    return _elapsedMs + (performance.now() - _origin);
  };

  const handleExit = (code: number) => {
    const msg =
      code > 1
        ? (errorMessage ?? settings.messages.error)
        : (cancelMessage ?? settings.messages.cancel);
    isCancelled = code === 1;
    if (isSpinnerActive) {
      _stop(msg, code);
      if (isCancelled && typeof onCancel === 'function') {
        onCancel();
      }
    }
  };

  const errorEventHandler = () => handleExit(2);
  const signalEventHandler = () => handleExit(1);
  // A one-shot listener is removed before it runs, so keep a removal until this callback returns.
  const removedInDelivery = new Set<string | symbol>();
  const trackRemoval = (event: string | symbol, listener: unknown) => {
    if (!spinnerSignalListeners.has(listener)) {
      removedInDelivery.add(event);
      process.nextTick(() => removedInDelivery.delete(event));
    }
  };
  const ownedByAnother = (processSignal: ProcessSignal) =>
    removedInDelivery.has(processSignal) ||
    process.listeners(processSignal).some((listener) => !spinnerSignalListeners.has(listener));
  // A listener replaces the default action, so the only owner raises the signal again.
  // An emit without the signal name only stops the spinner.
  const processSignalHandlers = PROCESS_SIGNALS.map((processSignal) => {
    const handler = (received?: NodeJS.Signals) => {
      const raise = received === processSignal && !ownedByAnother(processSignal);
      handleExit(1);
      if (raise) {
        endBySignal(processSignal, process.pid);
      }
    };
    return [processSignal, handler] as const;
  });
  // Raw mode turns Ctrl+C into a key, so send SIGINT to the process group as the terminal would.
  const interrupt = () => {
    handleExit(1);
    endBySignal('SIGINT', 0);
  };

  const registerHooks = () => {
    // Reference: https://nodejs.org/api/process.html#event-uncaughtexception
    process.on('uncaughtExceptionMonitor', errorEventHandler);
    // Reference: https://nodejs.org/api/process.html#event-unhandledrejection
    process.on('unhandledRejection', errorEventHandler);
    // Reference Signal Events: https://nodejs.org/api/process.html#signal-events
    for (const [processSignal, handler] of processSignalHandlers) {
      spinnerSignalListeners.add(handler);
      // Run first, so that an observer such as signal-exit finds no spinner listener left.
      process.prependListener(processSignal, handler);
    }
    process.on('exit', handleExit);
    process.on('removeListener', trackRemoval);

    if (signal) {
      signal.addEventListener('abort', signalEventHandler);
    }
  };

  const clearHooks = () => {
    process.removeListener('uncaughtExceptionMonitor', errorEventHandler);
    process.removeListener('unhandledRejection', errorEventHandler);
    process.removeListener('removeListener', trackRemoval);
    for (const [processSignal, handler] of processSignalHandlers) {
      process.removeListener(processSignal, handler);
      spinnerSignalListeners.delete(handler);
    }
    process.removeListener('exit', handleExit);

    if (signal) {
      signal.removeEventListener('abort', signalEventHandler);
    }
  };

  const clearSequence = () => {
    if (previousRows === 0 || isCI) {
      return '';
    }
    return (previousRows > 1 ? cursor.up(previousRows - 1) : '') + cursor.to(0) + erase.down();
  };

  const hasGuide = getGuide(opts);

  const startLoop = (): void => {
    isSpinnerActive = true;
    unblock = isCI ? () => {} : blockInput(output, interrupt);
    _origin = performance.now();
    previousRows = 0;
    if (hasGuide) {
      output.write(`${color.gray(S_BAR)}\n`);
    }
    let frameIndex = 0;
    let indicatorTimer = 0;
    let previousLabel: string | undefined;
    registerHooks();
    const renderFrame = (): void => {
      if (isCI && previousRows > 0) {
        return;
      }
      const frame = styleFn(frames[frameIndex] ?? (unicode ? '◒' : 'o'));
      // `styleFrame` can stop the spinner, for example when it aborts the signal.
      if (!isSpinnerActive) {
        return;
      }
      let label: string;
      if (isCI) {
        label = `${_message}...`;
      } else if (indicator === 'timer') {
        label = `${_message} ${formatTimer(getElapsedMs())}`;
      } else {
        const loadingDots = '.'.repeat(Math.floor(indicatorTimer)).slice(0, 3);
        label = _message + loadingDots;
      }

      const singleCell = !frame.includes('\n') && stringWidth(frame) === 1;
      if (singleCell && label === previousLabel) {
        // Keep the cursor after the label so typing during a spin doesn't erase it.
        output.write(cursor.save + cursor.to(0) + frame + cursor.restore);
      } else {
        const wrapped = wrapAnsi(`${frame} ${label}`, columns, { hard: true, trim: false });
        // A separate erase can leave a blank line on screen between writes.
        output.write(isCI ? `${wrapped}\n` : clearSequence() + wrapped);
        previousRows = wrapped.split('\n').length;
        previousLabel = singleCell && previousRows === 1 ? label : undefined;
      }

      frameIndex = frameIndex + 1 < frames.length ? frameIndex + 1 : 0;
      // indicator increase by 1 every 8 frames
      indicatorTimer = indicatorTimer < 4 ? indicatorTimer + 0.125 : 0;
    };
    // Paint the first frame synchronously so the message shows the instant
    // start() is called, rather than only after the first interval tick. This
    // also means the message is visible before a synchronous, event-loop-blocking
    // operation that would otherwise starve the interval. The interval then
    // drives the ongoing animation.
    renderFrame();
    if (!isCI && isSpinnerActive) {
      loop = setInterval(renderFrame, delay);
    }
    if (signal?.aborted) {
      signalEventHandler();
    }
  };

  const start = (msg = ''): void => {
    if (isSpinnerActive) {
      return;
    }
    isCancelled = false;
    _elapsedMs = 0;
    _message = removeTrailingDots(msg);
    startLoop();
  };

  // oxlint-disable-next-line no-underscore-dangle
  const _stop = (msg = '', code = 0, silent: boolean = false, preserveElapsed = false): void => {
    if (!isSpinnerActive) {
      return;
    }
    const elapsedMs = getElapsedMs();
    isSpinnerActive = false;
    isCancelled = code === 1;
    clearInterval(loop);
    try {
      const clear = clearSequence();
      if (silent) {
        if (clear) {
          output.write(clear);
        }
        return;
      }
      const step =
        code === 0
          ? completeColor(S_STEP_SUBMIT)
          : code === 1
            ? color.red(S_STEP_CANCEL)
            : color.red(S_STEP_ERROR);
      _message = msg ?? _message;
      const timer = indicator === 'timer' ? ` ${formatTimer(elapsedMs)}` : '';
      output.write(`${clear}${step} ${_message}${timer}\n`);
    } finally {
      if (!preserveElapsed) {
        _elapsedMs = 0;
      }
      previousRows = 0;
      clearHooks();
      unblock?.();
    }
  };

  const pause = (): void => {
    if (!isSpinnerActive) {
      return;
    }
    _elapsedMs = getElapsedMs();
    _stop(_message, 0, true, true);
  };
  const resume = (msg = _message): void => {
    if (isSpinnerActive) {
      return;
    }
    _message = removeTrailingDots(msg);
    startLoop();
  };
  const stop = (msg = ''): void => _stop(msg, 0);
  const cancel = (msg = ''): void => _stop(msg, 1);
  const error = (msg = ''): void => _stop(msg, 2);
  const clear = (): void => _stop('', 0, true);

  const message = (msg = ''): void => {
    _message = removeTrailingDots(msg ?? _message);
  };

  return {
    start,
    pause,
    resume,
    stop,
    message,
    cancel,
    error,
    clear,
    get isCancelled() {
      return isCancelled;
    },
  };
};
