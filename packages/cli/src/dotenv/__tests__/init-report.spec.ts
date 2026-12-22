import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Exposure } from '../classify.ts';
import type { EnvFiles } from '../env-files.ts';
import {
  createdMessage,
  describeExposures,
  environmentNote,
  exampleValuesNote,
  loadErrorWarning,
  printReport,
  secretWarnings,
  trackedSecretsWarning,
} from '../init-report.ts';
import type { ItemSource } from '../new-schema.ts';

const NO_FILES: EnvFiles = { loaded: [], examples: [], others: [], directories: [] };
const NO_VALUES = { values: new Map(), examples: new Map(), sources: new Map(), problems: [] };

function exposures(...groups: Array<[Exposure, ReadonlyArray<string>]>): Array<[string, Exposure]> {
  return groups.flatMap(([exposure, keys]) =>
    keys.map((key): [string, Exposure] => [key, exposure]),
  );
}

/** The message for items from `sources`, with a value of `A` in an env file. */
function created(sources: Record<string, ItemSource>, files: Partial<EnvFiles>): string {
  const env = { ...NO_VALUES, values: new Map([['A', ['1']]]) };
  return createdMessage(new Map(Object.entries(sources)), { ...NO_FILES, ...files }, env);
}

describe('createdMessage', () => {
  it('names the sources of the items', () => {
    const loaded = ['.env', '.env.local'];
    const examples = ['.env.example', '.env.sample'];
    expect(created({ A: 'env-files', B: 'example' }, { loaded, examples })).toBe(
      'Created .env.schema with 2 items from .env.example, .env, and .env.local',
    );
    expect(created({ C: 'code' }, {})).toBe('Created .env.schema with 1 item from the source code');
    expect(created({ A: 'env-files', C: 'code' }, { loaded: ['.env'] })).toBe(
      'Created .env.schema with 2 items from .env and the source code',
    );
  });

  it('names the files that varlock does not load, but whose names it reads', () => {
    const files = { loaded: ['.env'], examples: ['.env.example', '.env.sample'] };
    expect(created({ A: 'env-files' }, { ...files, others: ['.env.template'] })).toBe(
      'Created .env.schema with 1 item from .env.example and .env',
    );
    expect(created({ T: 'env-files' }, { ...files, others: ['.env.template'] })).toBe(
      'Created .env.schema with 1 item from .env.example, .env, .env.sample, and .env.template',
    );
  });

  it('names no source for the items that the user wrote', () => {
    expect(created({ C: 'example' }, {})).toBe('Created .env.schema with 1 item');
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
    expect(exampleValuesNote([], [])).toEqual([]);
    expect(exampleValuesNote(['A'], [])).toEqual([
      'The example value of A is an `@example` now, because varlock uses a value in the schema as the default.',
    ]);
    expect(exampleValuesNote(['A', 'B', 'C'], [])[0]).toMatch(
      /^The example values of A, B, and C are `@example` now/,
    );
  });

  it('names the items that lost the value', () => {
    expect(exampleValuesNote([], ['A'])).toEqual([
      'The schema has no example value for A, because it does not fit into an `@example`.',
    ]);
    expect(exampleValuesNote(['A'], ['B', 'C'])).toEqual([
      expect.stringMatching(/^The example value of A is/),
      'The schema has no example values for B and C, because they do not fit into an `@example`.',
    ]);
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
    const secrets = exposures(['sensitive', ['VITE_KEY', 'DB_PASSWORD', 'EMPTY_KEY']]);
    expect(secretWarnings(secrets, env)).toEqual([
      expect.stringMatching(/^VITE_KEY has a public prefix/),
      expect.stringMatching(/^DB_PASSWORD has a short value\./),
    ]);
    expect(secretWarnings(exposures(['sensitive', ['EMPTY_KEY', 'OTHER_KEY']]), env)).toEqual([]);
  });

  it('warns about a public variable with the name of a secret', () => {
    const values = new Map([['VITE_SHOW_PASSWORD', ['true']]]);
    const items = exposures(['public', ['VITE_APP_SECRET', 'VITE_API_KEY', 'VITE_SHOW_PASSWORD']]);
    expect(secretWarnings(items, { ...NO_VALUES, values })).toEqual([
      'VITE_APP_SECRET has the name of a secret, but the prefix makes it public, so the build puts the value into client code. If it is a secret, use it only in server code, under a name without the prefix, and replace it.',
    ]);
  });
});

describe('trackedSecretsWarning', () => {
  it('names the files that Git has, and the secrets in them', () => {
    expect(trackedSecretsWarning([], ['A'])).toEqual([]);
    expect(trackedSecretsWarning(['.env'], ['API_KEY'])).toEqual([
      'Git does not ignore .env, which has the value of API_KEY. Add the file to .gitignore, or keep the value in a file that Git ignores. If a commit has it already, replace the secret.',
    ]);
    expect(trackedSecretsWarning(['.env', '.env.production'], names(9))).toEqual([
      'Git does not ignore .env and .env.production, which have the values of K1, K2, K3, K4, K5, K6, and 3 more. Add the files to .gitignore, or keep the values in a file that Git ignores. If a commit has them already, replace the secrets.',
    ]);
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
