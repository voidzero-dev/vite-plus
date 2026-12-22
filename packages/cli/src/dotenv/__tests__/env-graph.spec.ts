import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  checkPassMessage,
  injectedEnv,
  itemsWithWarnings,
  loadedFiles,
  parseEnvGraph,
  renderValues,
  unmaskedNumbersWarning,
  unmatchedEnvWarning,
} from '../env-graph.ts';
import type { LoadedEnvGraph, LoadedEnvItem } from '../integration.ts';

const cwd = path.resolve('/project');

/** A graph with `config`, and `files` in the order in which varlock loaded them. */
function graph(config: Record<string, LoadedEnvItem>, ...files: Array<string>): LoadedEnvGraph {
  return {
    config,
    basePath: cwd,
    // varlock lists the source with the highest precedence first.
    sources: files.toReversed().map((file) => ({ path: file, enabled: true })),
  };
}

describe('parseEnvGraph', () => {
  it('reads the graph and ignores other output', () => {
    expect(parseEnvGraph('note: cached\n{"config":{"A":{"value":1}}}\n')).toEqual({
      config: { A: { value: 1 } },
    });
    // A plugin of the schema can print JSON too.
    expect(parseEnvGraph('{"level":"info"}\n{"config":{}}\r\nupdate available')).toEqual({
      config: {},
    });
    const other = '{"config":{"level":"info"}}';
    expect(parseEnvGraph(`${other}\n{"config":{"A":{}}}\n{"level":"info"}`)).toEqual({
      config: { A: {} },
    });
    // Also text without a line break.
    expect(parseEnvGraph('{ 10% }\r{ 100% }\r{"config":{"A":{}}}\n')).toEqual({
      config: { A: {} },
    });
    for (const output of ['{"A":"1"}', '[1]', '{', '']) {
      expect(parseEnvGraph(output)).toBeUndefined();
    }
  });
});

describe('loadedFiles', () => {
  it('lists the loaded files in load order, relative to the working directory', () => {
    const { sources = [], ...rest } = graph({}, '.env.schema', '.env', '.env.local');
    const withOthers = [{ enabled: true }, { path: '.env.staging', enabled: false }, ...sources];
    expect(loadedFiles({ ...rest, sources: withOthers }, cwd)).toEqual([
      '.env.schema',
      '.env',
      '.env.local',
    ]);
    const basePath = path.join(cwd, 'config');
    expect(loadedFiles({ ...rest, sources, basePath }, path.join(cwd, 'app'))).toEqual([
      '../config/.env.schema',
      '../config/.env',
      '../config/.env.local',
    ]);
  });
});

describe('checkPassMessage', () => {
  it('counts the items and names the files', () => {
    const items = { A: { value: 1 }, B: { isSensitive: false } };
    expect(checkPassMessage(graph(items, '.env.schema', '.env'), cwd)).toBe(
      'Found no errors in 2 config items (1 has a value), loaded from .env.schema, .env',
    );
    expect(checkPassMessage(graph({ A: {} }, '.env.schema'), cwd)).toBe(
      'Found no errors in 1 config item (0 have a value), loaded from .env.schema',
    );
  });
});

describe('unmatchedEnvWarning', () => {
  it('warns when --env loaded no file of that environment', () => {
    expect(
      unmatchedEnvWarning(graph({}, '.env.schema', '.env.staging'), 'staging'),
    ).toBeUndefined();
    expect(
      unmatchedEnvWarning(graph({}, '.env.schema', 'config/.env.staging.local'), 'staging'),
    ).toBeUndefined();
    expect(unmatchedEnvWarning(graph({}, '.env.schema', '.env.staging'), 'stagign')).toBe(
      'varlock loaded no .env.stagign or .env.stagign.local file for `--env stagign`. Check the environment name.',
    );
  });
});

describe('itemsWithWarnings', () => {
  it('reads the items that have a warning from the summary', () => {
    const summary = [
      '🧐 \u001B[33mVITE_DSN\u001B[39m\u001B[35m*\u001B[39m',
      '   └ "https://user:secret@example.com"',
      '\u001B[33m   - [WARNING] Value contains the sensitive value of DB_PASSWORD\u001B[39m',
      '     Mark this item `@sensitive`.',
      '✅ DB_PASSWORD  🔐sensitive',
      '   └ s3▒▒▒▒▒',
      '❌ PORT*',
      '   └ "x"',
      '   - Value is not a number',
      '✅ NOTE',
      '   └ "first line',
      'a TEXT in a value"',
      '🧐 LOG_LEVEL*  🔐sensitive',
      '   └ in▒▒▒▒▒',
      '   - [WARNING] Value is very short! Is it actually sensitive?',
      '   - [WARNING] another one',
      '',
    ].join('\n');
    const config = { VITE_DSN: {}, DB_PASSWORD: {}, PORT: {}, NOTE: {}, LOG_LEVEL: {} };
    expect(itemsWithWarnings(graph(config), summary)).toEqual(['VITE_DSN', 'LOG_LEVEL']);
    expect(itemsWithWarnings(graph(config), '')).toEqual([]);
  });
});

describe('renderValues', () => {
  const config: Record<string, LoadedEnvItem> = {
    API_URL: { value: 'http://localhost:3000' },
    API_PORT: { value: 3000 },
    DEBUG: { value: false },
    GREETING: { value: 'hello "world"' },
    PRICE: { value: '$5' },
    WINDOWS: { value: String.raw`C:\new` },
    DIRECTORY: { value: 'C:\\Program Files\\' },
    ACCOUNT: { value: '{\n  "key": "A\\nB"\n}' },
    QUOTES: { value: `it's "fine"` },
    QUOTE: { value: `it's $5\n"fine"` },
    LIST: { value: ['a', 'b'], envStr: 'a,b' },
    EMPTY: {},
  };

  it('renders lines of an env file, with quotes where a value needs them', () => {
    expect(renderValues(graph(config), 'env', false).split('\n')).toEqual([
      'API_URL=http://localhost:3000',
      'API_PORT=3000',
      'DEBUG=false',
      `GREETING='hello "world"'`,
      "PRICE='$5'",
      String.raw`WINDOWS='C:\new'`,
      // A backslash before the closing quote would escape it.
      'DIRECTORY=C:\\Program Files\\',
      "ACCOUNT='{",
      String.raw`  "key": "A\nB"`,
      "}'",
      String.raw`QUOTES="it's \"fine\""`,
      String.raw`QUOTE="it's \$5\n\"fine\""`,
      'LIST=a,b',
      'EMPTY=',
    ]);
  });

  it('names the items whose value has no notation in an env file', () => {
    const items = {
      OK: { value: "it's" },
      TEXT: { value: String.raw`it's C:\new` },
      END: { value: "it's\\" },
    };
    expect(() => renderValues(graph(items), 'env', false)).toThrow(
      'An env file has no notation for the value of TEXT, END. Use `--format json`.',
    );
  });

  it('warns about sensitive numbers, which varlock run does not mask', () => {
    const items = {
      PIN: { value: 987_654, isSensitive: true },
      PORT: { value: 3000 },
      KEY: { value: '987654', isSensitive: true },
    };
    expect(unmaskedNumbersWarning(graph(items))).toContain('can show PIN, because');
    expect(unmaskedNumbersWarning(graph({ PORT: items.PORT, KEY: items.KEY }))).toBeUndefined();
  });

  it('renders shell exports, without the variables that have no value', () => {
    // zsh replaces `=ls` with the path of the command.
    const items = { A: { value: "it's" }, B: { value: '=ls' }, C: {} };
    const lines = [String.raw`export A='it'\''s'`, "export B='=ls'"];
    expect(renderValues(graph(items), 'shell', false).split('\n')).toEqual(lines);
    const settings = { injectUndefinedAsEmpty: true };
    expect(renderValues({ ...graph(items), settings }, 'shell', false).split('\n')).toEqual([
      ...lines,
      "export C=''",
    ]);
  });

  it('renders JSON with the types of the values', () => {
    const items = { PORT: { value: 1 }, LIST: config.LIST, EMPTY: {} };
    expect(JSON.parse(renderValues(graph(items), 'json', false))).toEqual({
      PORT: 1,
      LIST: ['a', 'b'],
    });
  });

  it('never prints the plaintext that varlock leaves in a masked item', () => {
    const masked = {
      // `varlock load --agent` masks `value` only.
      KEYS: { value: '[REDACTED]', envStr: 'secret-1,secret-2', isSensitive: true },
      KEY: { value: 'se▒▒▒▒▒', isSensitive: true },
      OPTIONAL: { isSensitive: true },
    };
    expect(renderValues(graph(masked), 'env', true).split('\n')).toEqual([
      "KEYS='[REDACTED]'",
      "KEY='se▒▒▒▒▒'",
      'OPTIONAL=',
    ]);
    for (const format of ['env', 'shell', 'json'] as const) {
      expect(renderValues(graph(masked), format, true)).not.toContain('secret-1');
    }
  });

  it('prints nothing for a schema without items', () => {
    expect(renderValues(graph({}), 'env', false)).toBe('');
  });
});

describe('injectedEnv', () => {
  it('has the graph and a setting that the command does not get', () => {
    const { __VARLOCK_ENV: blob, ...rest } = injectedEnv(graph({ A: { value: 'a' } }, '.env'));
    expect(rest).toEqual({ _VARLOCK_USE_INJECTED_ENV: '1' });
    expect(JSON.parse(blob ?? '')).toEqual({
      ...graph({}, '.env'),
      config: { A: { value: 'a' }, _VARLOCK_USE_INJECTED_ENV: { value: '1', isInternal: true } },
    });
  });
});
