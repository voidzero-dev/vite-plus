import type { State } from '@clack/core';
import color from 'picocolors';

import { completeColor, unicodeOr } from './common.js';
import type { SpinnerOptions, SpinnerResult } from './spinner.js';
import { spinner } from './spinner.js';

const S_PROGRESS_CHAR: Record<NonNullable<ProgressOptions['style']>, string> = {
  light: unicodeOr('─', '-'),
  heavy: unicodeOr('━', '='),
  block: unicodeOr('█', '#'),
};

export interface ProgressOptions extends SpinnerOptions {
  style?: 'light' | 'heavy' | 'block';
  max?: number;
  size?: number;
}

export interface ProgressResult extends SpinnerResult {
  /** Moves the bar by `step`, which can be negative. The bar stays between empty and full. */
  advance(step?: number, msg?: string): void;
}

export function progress({
  style = 'heavy',
  max: userMax = 100,
  size: userSize = 40,
  ...spinnerOptions
}: ProgressOptions = {}): ProgressResult {
  const spin = spinner(spinnerOptions);
  let value = 0;
  let previousMessage = '';

  const max = Math.max(1, userMax);
  const size = Math.max(1, userSize);

  // eslint-disable-next-line unicorn/consistent-function-scoping -- kept inline for readability
  const activeStyle = (state: State) => {
    switch (state) {
      case 'initial':
      case 'active':
        return color.blue;
      case 'error':
      case 'cancel':
        return color.red;
      case 'submit':
        return completeColor;
      default:
        return color.blue;
    }
  };
  const drawProgress = (state: State, msg: string) => {
    const active = Math.floor((value / max) * size);
    return `${activeStyle(state)(S_PROGRESS_CHAR[style].repeat(active))}${color.dim(S_PROGRESS_CHAR[style].repeat(size - active))} ${msg}`;
  };

  const start = (msg = '') => {
    previousMessage = msg;
    spin.start(drawProgress('initial', msg));
  };
  const advance = (step = 1, msg?: string): void => {
    value = Math.max(0, Math.min(max, step + value));
    spin.message(drawProgress('active', msg ?? previousMessage));
    previousMessage = msg ?? previousMessage;
  };
  return {
    start,
    pause: spin.pause.bind(spin),
    resume: (msg?: string) => {
      const nextMessage = msg ?? previousMessage;
      previousMessage = nextMessage;
      spin.resume(drawProgress('active', nextMessage));
    },
    stop: spin.stop.bind(spin),
    cancel: spin.cancel.bind(spin),
    error: spin.error.bind(spin),
    clear: spin.clear.bind(spin),
    advance,
    message: (msg: string) => advance(0, msg),
    get isCancelled() {
      return spin.isCancelled;
    },
  };
}
