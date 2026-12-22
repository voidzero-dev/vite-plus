import { spawn, spawnSync } from 'node:child_process';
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
      // Code has `false` and round numbers everywhere.
      ENABLE_CACHE: { value: false, isSensitive: true },
      TIMEOUT: { value: 30_000, isSensitive: true },
      ACCOUNT: { value: 482_617_350_912, isSensitive: true },
    });
    expect(items.map(({ key }) => key)).toEqual(['SECRET', 'ACCOUNT']);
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
    ['HTML of React', '<p>sk_live_&quot;51&#x27;H&lt;$&amp;/x</p>'],
    ['HTML of Preact', "<p>sk_live_&quot;51'H&lt;$&amp;/x</p>"],
    [
      'the state of a server that serialize-javascript writes',
      String.raw`{"key":"sk_live_\"51'H\u003C$&\u002Fx"}`,
    ],
    [
      'the state of a server that Next.js writes',
      String.raw`{"key":"sk_live_\"51'H\u003c$\u0026/x"}`,
    ],
    ['a URL', `/?key=${encodeURIComponent(SECRET)}`],
    ['a URL of URLSearchParams', `/?${new URLSearchParams({ key: SECRET }).toString()}`],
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

  it('finds text that only Svelte leaves without an entity', () => {
    const password = { SECRET: { value: 'a&b<c>d-long', isSensitive: true } };
    expect(leakedKeys('<p>a&amp;b&lt;c>d-long</p>', password)).toEqual(['SECRET']);
  });

  it('finds a value without the line break at its end', () => {
    const items = { SECRET: { value: 'a-secret-from-a-file\n', isSensitive: true } };
    expect(leakedKeys("const a = 'a-secret-from-a-file';", items)).toEqual(['SECRET']);
  });

  const KEY_LINE = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
  const PEM = `-----BEGIN PRIVATE KEY-----\n${KEY_LINE}\n-----END PRIVATE KEY-----\n`;

  it.each([
    ['in PEM format', PEM],
    ['with `\\n` for each line break', PEM.replaceAll('\n', String.raw`\n`)],
    ['in the JSON of a service account', JSON.stringify({ private_key: PEM })],
  ])('finds one line of a key %s', (_, value) => {
    const key = { KEY: { value, isSensitive: true } };
    const code = `["-----BEGIN PRIVATE KEY-----","${KEY_LINE}"].join("")`;
    expect(leakedKeys(code, key)).toEqual(['KEY']);
    expect(leakedKeys(PEM, key)).toEqual(['KEY']);
    expect(leakedKeys('-----BEGIN PRIVATE KEY-----', key)).toEqual([]);
  });

  it('does not take another OpenSSH key for the one of the env', () => {
    // The first line has the format and the type of the key.
    const start = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW';
    const keyWith = (line: string) =>
      `-----BEGIN OPENSSH PRIVATE KEY-----\n${start}\n${line}\n-----END OPENSSH PRIVATE KEY-----\n`;
    const line = 'QyNTUxOQAAACDPqJH4v2sHkqXgQ3bq0m9oYxTn8f1rLw5e7dZc6uVbNAAAAJjGk2WTxpNl';
    const key = { KEY: { value: keyWith(line), isSensitive: true } };
    expect(leakedKeys(keyWith(line).replaceAll('\n', '\r\n'), key)).toEqual(['KEY']);
    const other = 'QyNTUxOQAAACBq8m1VZ0sYw3c5n7Kf2dXhR9uTgL4eJpAoBiCkDlEmFnGAAAAJhRt7Yc';
    expect(leakedKeys(keyWith(other), key)).toEqual([]);
  });

  it('gives the first place of each item', () => {
    const two = { ...items, OTHER: { value: 'other-value', isSensitive: true } };
    const text = `// é\nconst a = 'other-value';\nconst b = 'other-value';\n${SECRET}`;
    expect(findLeaks('app.js', Buffer.from(text), sensitiveItems(two))).toEqual([
      { key: 'SECRET', file: 'app.js', line: 4, column: 1 },
      { key: 'OTHER', file: 'app.js', line: 2, column: 12 },
    ]);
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
    const long = 'line\n'.repeat(5000);
    fs.writeFileSync(file, long);
    expect(readText(file)?.toString()).toBe(long);
  });

  it('gives the text of a UTF-16 file, which `>` writes in Windows PowerShell', () => {
    const file = path.join(directory, 'file');
    const text = `KEY=é\n${SECRET.repeat(1000)}`;
    fs.writeFileSync(file, Buffer.from(`\uFEFF${text}`, 'utf16le'));
    expect(readText(file)?.toString()).toBe(text);
  });

  it.skipIf(process.platform === 'win32')('reads a pipe from its start', () => {
    const pipe = path.join(directory, 'pipe');
    spawnSync('mkfifo', [pipe]);
    spawn('sh', ['-c', `printf '%s' "$TEXT" > "${pipe}"`], { env: { TEXT: SECRET } });
    expect(readText(pipe)?.toString()).toBe(SECRET);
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
