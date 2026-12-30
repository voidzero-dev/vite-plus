// The `@type` of a variable in a new schema, from its name and its values.

import { isBoolean, isPlainNumber, ruleName } from './classify.ts';

const PORT_NAME = /(?:^|_)PORT$/;
/** The last part of a name whose digits are a text. A later value can start with a zero. */
const TEXT_NAME = /(?:^|_)(?:ID|ZIP|POSTCODE|PHONE|PIN|CODE)$/;

function isPort(value: string): boolean {
  return /^(?:0|[1-9]\d{0,4})$/.test(value) && Number(value) <= 65_535;
}

function isUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) && URL.canParse(value);
}

/** varlock takes no umlaut, no `_`, and no IP address behind the `@`. */
function isEmail(value: string): boolean {
  return /^[\w.+-]+@(?:[a-z\d-]+\.)+[a-z]{2,}$/i.test(value);
}

/** Whether varlock reads `value` as a number or a boolean. */
function isNoText(value: string): boolean {
  return isBoolean(value) || isPlainNumber(value);
}

/**
 * The type for the variable `key`, or `undefined` for a text. varlock accepts
 * each of `values` for it, and does not change one.
 *
 * varlock masks only text in logs, and rejects a number for an item with
 * `@sensitive`, so a secret gets `string` when a value is a number or a boolean.
 */
export function variableType(
  key: string,
  values: ReadonlyArray<string>,
  isSecret: boolean,
): string | undefined {
  const name = ruleName(key);
  if (isSecret && values.some(isNoText)) {
    return 'string';
  }
  if (TEXT_NAME.test(name) && values.every((value) => /^\d+$/.test(value))) {
    return 'string';
  }
  if (values.length === 0) {
    return undefined;
  }
  const every = (accepts: (value: string) => boolean) => values.every(accepts);
  if (PORT_NAME.test(name) && every(isPort)) {
    return 'port';
  }
  if (every(isBoolean)) {
    return 'boolean';
  }
  if (every(isPlainNumber)) {
    // A later value can be `true`.
    return every((value) => value === '0' || value === '1') ? undefined : 'number';
  }
  if (values.some(isNoText)) {
    // One environment has a number, and another one a text.
    return 'string';
  }
  return every(isUrl) ? 'url' : every(isEmail) ? 'email' : undefined;
}
