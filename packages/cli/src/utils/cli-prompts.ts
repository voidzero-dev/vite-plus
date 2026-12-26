import type {
  CANCEL_SYMBOL,
  ConfirmOptions,
  MultiSelectOptions,
  SelectOptions,
  TextOptions,
} from '@voidzero-dev/vite-plus-prompts';
import {
  cancel,
  confirm as rawConfirm,
  isCancel,
  multiselect as rawMultiselect,
  select as rawSelect,
  text as rawText,
} from '@voidzero-dev/vite-plus-prompts';

export function cancelAndExit(message = 'Operation cancelled', exitCode = 0): never {
  cancel(message);
  process.exit(exitCode);
}

// Only cancellation ends the command. Empty selections and negative answers are valid.
function unwrap<T>(answer: T | typeof CANCEL_SYMBOL): T {
  if (isCancel(answer)) {
    cancelAndExit();
  }
  return answer;
}

export async function select<T>(options: SelectOptions<T>) {
  return unwrap(await rawSelect(options));
}

export async function multiselect<T>(options: MultiSelectOptions<T>) {
  return unwrap(await rawMultiselect(options));
}

export async function confirm(options: ConfirmOptions) {
  return unwrap(await rawConfirm(options));
}

export async function text(options: TextOptions) {
  return unwrap(await rawText(options));
}
