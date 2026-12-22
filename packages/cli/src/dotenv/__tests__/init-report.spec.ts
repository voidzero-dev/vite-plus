import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Exposure } from '../classify.ts';
import {
  createdMessage,
  describeExposures,
  environmentNote,
  exampleValuesNote,
  loadErrorWarning,
  printReport,
  secretWarnings,
} from '../init-report.ts';

const NO_FILES = { loaded: [], examples: [], directories: [] };
const NO_VALUES = { values: new Map(), examples: new Map(), problems: [] };

function exposures(...groups: Array<[Exposure, ReadonlyArray<string>]>): Array<[string, Exposure]> {
  return groups.flatMap(([exposure, keys]) =>
    keys.map((key): [string, Exposure] => [key, exposure]),
  );
}

describe('createdMessage', () => {
  it('names the sources of the items', () => {
    const env = { ...NO_VALUES, values: new Map([['A', ['1']]]), examples: new Map([['B', '']]) };
    const files = { ...NO_FILES, loaded: ['.env', '.env.local'], examples: ['.env.example'] };
    expect(createdMessage(['A', 'B'], files, env)).toBe(
      'Created .env.schema with 2 items from .env.example, .env, and .env.local',
    );
    expect(createdMessage(['C'], NO_FILES, NO_VALUES)).toBe(
      'Created .env.schema with 1 item from the source code',
    );
  });
});

/** Names such as `K1`. */
function names(count: number): Array<string> {
  return Array.from({ length: count }, (_, index) => `K${index + 1}`);
}

describe('describeExposures', () => {
  it('groups the items of a client app, and explains the groups that need it', () => {
    const { rows, notes } = describeExposures(
      exposures(['public', ['VITE_A']], ['server', ['PORT']], ['unclear', ['REF']]),
      true,
    );
    expect(rows).toEqual([
      '  public           VITE_A',
      '  public, dynamic  PORT',
      '  unclear          REF',
    ]);
    expect(notes).toEqual([
      expect.stringContaining('Server code reads public dynamic items at run time.'),
      expect.stringContaining('Mark those that are no secret `@public`.'),
    ]);
    expect(describeExposures(exposures(['public', ['VITE_A']]), true).notes).toEqual([]);
  });

  it('tells for a server that the items are public', () => {
    const { rows, notes } = describeExposures(
      exposures(['sensitive', ['KEY']], ['server', ['PORT']], ['unclear', ['REF']]),
      false,
    );
    expect(rows).toEqual([
      '  sensitive        KEY',
      '  public           PORT',
      '  unclear          REF',
    ]);
    expect(notes).toEqual([
      'varlock masks only the values of sensitive items in logs.',
      'Unclear items are public. Mark the secrets among them `@sensitive`.',
    ]);
  });

  it('shortens a long list of names', () => {
    const seven = describeExposures(exposures(['sensitive', names(7)]), true);
    expect(seven.rows).toEqual(['  sensitive        K1, K2, K3, K4, K5, K6, K7']);
    const nine = describeExposures(exposures(['sensitive', names(9)]), true);
    expect(nine.rows).toEqual(['  sensitive        K1, K2, K3, K4, K5, K6, and 3 more']);
  });
});

describe('exampleValuesNote', () => {
  it('names the items whose value was an example', () => {
    expect(exampleValuesNote([])).toEqual([]);
    expect(exampleValuesNote(['A'])[0]).toMatch(/^The example value of A is an `@example` now/);
    expect(exampleValuesNote(['A', 'B', 'C'])[0]).toMatch(
      /^The example values of A, B, and C are `@example` now/,
    );
  });
});

describe('environmentNote', () => {
  const schema = '# @defaultSensitive=false\n# ---\nA=\n';

  it('tells which commands load the env files of an environment', () => {
    const files = { ...NO_FILES, loaded: ['.env', '.env.development', '.env.production.local'] };
    expect(environmentNote(files, schema, true)).toEqual([
      'The Vite commands load .env.development and .env.production in the Vite mode of the same name. The `vp dotenv` commands load them with `--env`, as in `vp dotenv check --env production`.',
    ]);
    expect(environmentNote({ ...NO_FILES, loaded: ['.env.staging'] }, schema, false)).toEqual([
      'The `vp dotenv` commands load .env.staging with `--env`, as in `vp dotenv check --env staging`.',
    ]);
  });

  it('is empty without such a file, and for a schema that selects the environment', () => {
    expect(environmentNote({ ...NO_FILES, loaded: ['.env'] }, schema, true)).toEqual([]);
    const selects = '# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=development\n';
    expect(environmentNote({ ...NO_FILES, loaded: ['.env.test'] }, selects, true)).toEqual([]);
  });
});

describe('secretWarnings', () => {
  it('warns about a public prefix and about a short value', () => {
    const env = {
      ...NO_VALUES,
      values: new Map([
        ['VITE_KEY', ['sk_live_51H8x9k2eZvKYlo2C']],
        ['DB_PASSWORD', ['', 'hunter2']],
        ['EMPTY_KEY', ['']],
      ]),
    };
    expect(secretWarnings(['VITE_KEY', 'DB_PASSWORD', 'EMPTY_KEY'], env)).toEqual([
      expect.stringMatching(/^VITE_KEY has a public prefix/),
      expect.stringMatching(/^DB_PASSWORD has a short value\./),
    ]);
    expect(secretWarnings(['EMPTY_KEY', 'OTHER_KEY'], env)).toEqual([]);
  });
});

describe('loadErrorWarning', () => {
  it('names the items with an error, and not the text, which can have a part of a value', () => {
    const graph = {
      config: {},
      errors: { configItems: { A: 'ref(): invalid dependency: word1', B: 'Value is empty' } },
    };
    expect(loadErrorWarning(graph, 'production')).toEqual([
      'varlock reports errors for A and B in the env files of production. Run `vp dotenv check --env production` to see them. Put a value with `$` or `(` in single quotes, or varlock runs it.',
    ]);
    expect(loadErrorWarning({ config: {}, errors: { root: ['.env: Parse error'] } })).toEqual([
      'varlock reports errors. Run `vp dotenv check` to see them.',
    ]);
    expect(loadErrorWarning({ config: {} })).toEqual([]);
    expect(loadErrorWarning(undefined)).toHaveLength(1);
  });
});

describe('printReport', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints the rows, each changed file once, the notes, and the warnings', () => {
    const lines: Array<string> = [];
    const collect = (...text: Array<unknown>) => {
      lines.push(text.join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(collect);
    vi.spyOn(console, 'error').mockImplementation(collect);
    printReport({ changed: ['a', 'b', 'a'], notes: ['note'], warnings: ['careful'] }, ['  row']);
    expect(lines.slice(0, 3)).toEqual(['  row', '  changed          a, b', 'note']);
    expect(lines[3]).toContain('careful');
  });
});
