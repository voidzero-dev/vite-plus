import type { CANCEL_SYMBOL } from '@clack/core';
import { isCancel } from '@clack/core';

type Prettify<T> = {
  [P in keyof T]: T[P];
} & {};

export type PromptGroupAwaitedReturn<T> = {
  [P in keyof T]: Exclude<Awaited<T[P]>, symbol>;
};

type PromptGroupCancelContext<T> = {
  /** The answers given before the cancellation. */
  results: Prettify<Partial<PromptGroupAwaitedReturn<T>>>;
};

export interface PromptGroupOptions<T> {
  /**
   * Called when a prompt is canceled. The group does not ask the remaining
   * prompts, and returns the cancel symbol after this callback returns.
   */
  onCancel?: (opts: PromptGroupCancelContext<T>) => void;
}

// A prompt can skip itself only if its answer type includes `undefined`.
// TypeScript infers `undefined` through `Extract`. The intersection accepts it
// for `unknown`, the inferred answer of a prompt that reads `results`.
type SkippedAnswer<Answer> = Extract<Answer, undefined> | (Answer & undefined);

export type PromptGroup<T> = {
  [P in keyof T]: (opts: {
    results: Prettify<Partial<PromptGroupAwaitedReturn<Omit<T, P>>>>;
  }) => Promise<T[P]> | SkippedAnswer<T[P]>;
};

/**
 * Define a group of prompts to be displayed
 * and return a results of objects within the group.
 *
 * The group stops at the first canceled prompt and returns the cancel symbol.
 * Check the result with `isCancel()`, unless `onCancel` never returns, for
 * example because it exits the process.
 */
export function group<T>(
  prompts: PromptGroup<T>,
  opts: { onCancel: (opts: PromptGroupCancelContext<T>) => never },
): Promise<Prettify<PromptGroupAwaitedReturn<T>>>;
export function group<T>(
  prompts: PromptGroup<T>,
  opts?: PromptGroupOptions<T>,
): Promise<Prettify<PromptGroupAwaitedReturn<T>> | typeof CANCEL_SYMBOL>;
export async function group<T>(
  prompts: PromptGroup<T>,
  opts?: PromptGroupOptions<T>,
): Promise<Prettify<PromptGroupAwaitedReturn<T>> | typeof CANCEL_SYMBOL> {
  const results: Partial<PromptGroupAwaitedReturn<T>> = {};

  for (const name in prompts) {
    if (!Object.hasOwn(prompts, name)) {
      continue;
    }
    const result = await prompts[name]({ results });
    if (isCancel(result)) {
      opts?.onCancel?.({ results });
      return result;
    }
    Object.assign(results, { [name]: result });
  }

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every prompt has now populated its corresponding result.
  return results as PromptGroupAwaitedReturn<T>;
}
