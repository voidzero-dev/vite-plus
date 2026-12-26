import { describe, expect, it } from 'vitest';

import { variableType } from '../variable-type.ts';

/** The type of a variable whose name says nothing about it. */
function typeOf(values: Array<string>, isSecret = false): string | undefined {
  return variableType('SETTING', values, isSecret);
}

describe('variableType', () => {
  it('reads the type from the values', () => {
    expect(typeOf(['true', 'false'])).toBe('boolean');
    expect(typeOf(['-1.5', '40'])).toBe('number');
    expect(typeOf(['https://example.com', 'http://localhost:3000/a?b=1'])).toBe('url');
    expect(typeOf(['a.b+c@sub.example.co'])).toBe('email');
    expect(typeOf(['eu-west-1'])).toBeUndefined();
    expect(typeOf([])).toBeUndefined();
  });

  it('gives no type that rejects or changes a value', () => {
    // varlock changes the text of `1.10` with `@type=number`, and rejects the others.
    for (const value of [
      '1.10',
      '1e5',
      '007',
      '12345678901234567890',
      'postgres://db/app',
      'root@10.0.0.1',
      'x@my_host.com',
      'info@müller.de',
      'Shop <a@b.co>',
    ]) {
      expect(typeOf([value]), value).toBeUndefined();
    }
  });

  it('reads a number in one env file and a text in another as text', () => {
    expect(typeOf(['40', 'unlimited'])).toBe('string');
    expect(typeOf(['true', '1'])).toBe('string');
    // A flag: a later value can be `true`.
    expect(typeOf(['0', '1'])).toBeUndefined();
  });

  it('reads a port only with its name', () => {
    expect(variableType('SERVER_PORT', ['3000', '8080'], false)).toBe('port');
    expect(variableType('serverPort', ['3000'], false)).toBe('port');
    expect(variableType('PORT', ['0080'], false)).toBeUndefined();
    expect(variableType('PORT', ['70000'], false)).toBe('number');
    expect(typeOf(['3000'])).toBe('number');
  });

  it('reads a secret that looks like a number or a boolean as text, or varlock rejects it', () => {
    expect(typeOf(['123456789012'], true)).toBe('string');
    expect(typeOf(['1234', 'abc'], true)).toBe('string');
    expect(typeOf(['true'], true)).toBe('string');
    expect(typeOf(['abc'], true)).toBeUndefined();
    expect(typeOf([], true)).toBeUndefined();
  });

  it('reads the digits of an ID or a code as text', () => {
    // varlock removes the zero at the start of a later value from a number.
    for (const key of [
      'VITE_APP_ID',
      'appId',
      'ZIP',
      'COUNTRY_CODE',
      'SUPPORT_PHONE',
      'APP_ID_PROD',
    ]) {
      expect(variableType(key, ['123456'], false), key).toBe('string');
      expect(variableType(key, [], false), key).toBe('string');
      expect(variableType(key, ['abc'], false), key).toBeUndefined();
    }
    expect(variableType('MAX_FILE_SIZE', ['10737418240'], false)).toBe('number');
  });
});
