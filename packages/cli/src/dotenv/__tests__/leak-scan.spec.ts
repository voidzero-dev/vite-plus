import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { LoadedEnvItem } from '../integration.ts';
import { findLeaks, leakLines, readText, sensitiveItems } from '../leak-scan.ts';

const SECRET = 'sk_live_"51\'H<$&/x';

/** The keys that `text` has a value of. */
function leakedKeys(text: string, items: Record<string, LoadedEnvItem>): Array<string> {
  return findLeaks('app.js', Buffer.from(text), sensitiveItems(items)).map(({ key }) => key);
}

describe('sensitiveItems', () => {
  it('has the sensitive items with a value to look for', () => {
    const items = sensitiveItems({
      PUBLIC: { value: 'https://example.com' },
      SECRET: { value: SECRET, isSensitive: true },
      ALLOWED: { value: 'a-value-in-the-output', isSensitive: true, preventLeaks: false },
      EMPTY: { isSensitive: true },
      REGION: { value: 'eu-1', isSensitive: true },
    });
    expect(items.map(({ key }) => key)).toEqual(['SECRET']);
  });

  it('looks for long entries of a list or an object', () => {
    const roles = { value: ['admin', 'a-long-entry-value'], envStr: 'admin,a-long-entry-value' };
    const nested = { value: { db: { password: 'a-nested-password' } }, envStr: '{…}' };
    const items = {
      ROLES: { ...roles, isSensitive: true },
      SETTINGS: { ...nested, isSensitive: true },
    };
    expect(leakedKeys('const role = "admin";', items)).toEqual([]);
    expect(leakedKeys('"a-long-entry-value"', items)).toEqual(['ROLES']);
    expect(leakedKeys('"a-nested-password"', items)).toEqual(['SETTINGS']);
  });
});

describe('findLeaks', () => {
  const items = { SECRET: { value: SECRET, isSensitive: true } };
  const singleQuoted = `'${SECRET.replaceAll("'", String.raw`\'`)}'`;

  it.each([
    ['plain text', SECRET],
    ['JSON', JSON.stringify({ key: SECRET })],
    ['a string with single quotes', singleQuoted],
    ['HTML', '<p>sk_live_&quot;51&#39;H&lt;$&amp;/x</p>'],
    ['HTML text', '<p>sk_live_"51\'H&lt;$&amp;/x</p>'],
    ['a URL', `/?key=${encodeURIComponent(SECRET)}`],
    ['a source map', JSON.stringify({ sourcesContent: [`const key = ${singleQuoted};`] })],
    [
      'an inline source map',
      `//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify({ sourcesContent: [singleQuoted] })).toString('base64')}`,
    ],
  ])('finds a value in %s', (_, text) => {
    expect(leakedKeys(`first line\n${text}`, items)).toEqual(['SECRET']);
  });

  it('finds a value in a template literal', () => {
    const template = { SECRET: { value: 'a`b${c}\\d-long', isSensitive: true } };
    expect(leakedKeys('`a\\`b\\${c}\\\\d-long`', template)).toEqual(['SECRET']);
  });

  it('finds one line of a key in PEM format', () => {
    const line = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
    const value = `-----BEGIN PRIVATE KEY-----\n${line}\n-----END PRIVATE KEY-----\n`;
    const key = { KEY: { value, isSensitive: true } };
    expect(leakedKeys(`["-----BEGIN PRIVATE KEY-----","${line}"].join("")`, key)).toEqual(['KEY']);
    expect(leakedKeys('-----BEGIN PRIVATE KEY-----', key)).toEqual([]);
  });

  it('gives the first place of each item', () => {
    const two = { ...items, OTHER: { value: 'other-value', isSensitive: true } };
    const text = `// é\nconst a = 'other-value';\nconst b = 'other-value';\n${SECRET}`;
    expect(findLeaks('app.js', Buffer.from(text), sensitiveItems(two))).toEqual([
      { key: 'SECRET', file: 'app.js', line: 4, column: 1 },
      { key: 'OTHER', file: 'app.js', line: 2, column: 12 },
    ]);
  });

  it('skips binary content', () => {
    expect(leakedKeys(`\0${SECRET}`, items)).toEqual([]);
  });
});

describe('readText', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-leak-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('gives the content of a text file only', () => {
    const file = path.join(directory, 'file');
    fs.writeFileSync(file, 'text');
    expect(readText(file)?.toString()).toBe('text');
    fs.writeFileSync(file, '');
    expect(readText(file)?.toString()).toBe('');
    fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x00, 0x01]));
    expect(readText(file)).toBeUndefined();
  });
});

describe('leakLines', () => {
  it('names the items and the places, and has a limit', () => {
    const leak = { key: 'SECRET', file: 'dist/app.js', line: 2, column: 5 };
    expect(leakLines([leak], (file) => file)).toEqual(['  SECRET: dist/app.js:2:5']);
    const leaks = Array.from({ length: 25 }, (_, line) => ({
      key: 'A',
      file: 'a',
      line,
      column: 1,
    }));
    const lines = leakLines(leaks, (file) => file);
    expect(lines).toHaveLength(21);
    expect(lines.at(-1)).toBe('  and 5 more');
  });
});
