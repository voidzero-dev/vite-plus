import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChangedItem, ChangedSource } from '../changed-values.ts';
import type { Exposure } from '../classify.ts';
import type { EnvFiles, EnvFileValues, ExampleInUse } from '../env-files.ts';
import {
  changedValuesWarning,
  copiedValuesNote,
  createdMessage,
  defaultsNotes,
  describeExposures,
  environmentNote,
  exampleFileNote,
  exampleValuesNote,
  listsWarning,
  loadErrorWarning,
  printReport,
  secretWarnings,
  trackedSecretsWarning,
  unloadableWarning,
} from '../init-report.ts';

const NO_FILES: EnvFiles = { loaded: [], examples: [], directories: [], unloadable: [] };
const NO_VALUES: EnvFileValues = {
  texts: new Map(),
  values: new Map(),
  lists: [],
  examples: new Map(),
  problems: [],
  replaced: [],
};

function exposures(...groups: Array<[Exposure, ReadonlyArray<string>]>): Array<[string, Exposure]> {
  return groups.flatMap(([exposure, keys]) =>
    keys.map((key): [string, Exposure] => [key, exposure]),
  );
}

describe('createdMessage', () => {
  it('names the sources of the items', () => {
    const files = { ...NO_FILES, loaded: ['.env', '.env.local'], examples: ['.env.example'] };
    expect(createdMessage(2, files, false)).toBe(
      'Created .env.schema with 2 items from .env.example, .env, and .env.local',
    );
    expect(createdMessage(1, NO_FILES, true)).toBe(
      'Created .env.schema with 1 item from the source code',
    );
    expect(createdMessage(2, { ...NO_FILES, loaded: ['.env'] }, true)).toBe(
      'Created .env.schema with 2 items from .env and the source code',
    );
  });

  it('names no source for the items of a draft', () => {
    expect(createdMessage(1, NO_FILES, false)).toBe('Created .env.schema with 1 item');
  });
});

/** Names such as `K1`. */
function names(count: number): Array<string> {
  return Array.from({ length: count }, (_, index) => `K${index + 1}`);
}

describe('describeExposures', () => {
  it('groups the items of a client app, and explains the groups that need it', () => {
    const { rows, notes } = describeExposures(
      exposures(['public', ['APP_A']], ['server', ['PORT']], ['unclear', ['REF']]),
      'APP_',
    );
    expect(rows).toEqual([
      '  public           APP_A',
      '  public, dynamic  PORT',
      '  unclear          REF',
    ]);
    expect(notes).toEqual([
      expect.stringContaining('Server code reads public dynamic items at run time.'),
      'Unclear items are sensitive, as each item without the `APP_` prefix. Mark those that are no secret `@public`.',
    ]);
    expect(describeExposures(exposures(['public', ['APP_A']]), 'APP_').notes).toEqual([]);
  });

  it('tells for a server that the items are public', () => {
    const { rows, notes } = describeExposures(
      exposures(['sensitive', ['KEY']], ['server', ['PORT']], ['unclear', ['REF']]),
      undefined,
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
    const seven = describeExposures(exposures(['sensitive', names(7)]), 'VITE_');
    expect(seven.rows).toEqual(['  sensitive        K1, K2, K3, K4, K5, K6, K7']);
    const nine = describeExposures(exposures(['sensitive', names(9)]), 'VITE_');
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

/** The env files `files`, with the variables that each one sets. */
function settings(files: Record<string, ReadonlyArray<string>>): Pick<EnvFileValues, 'texts'> {
  const texts = new Map<string, Map<string, string>>();
  for (const [file, keys] of Object.entries(files)) {
    for (const key of keys) {
      texts.set(key, new Map([...(texts.get(key) ?? []), [file, '1']]));
    }
  }
  return { texts };
}

describe('defaultsNotes', () => {
  it('names the items that only the schema gives a value', () => {
    expect(defaultsNotes([], NO_VALUES, [])).toEqual([]);
    expect(defaultsNotes(['VITE_MOCK'], NO_VALUES, [])).toEqual([
      'No env file here sets VITE_MOCK, so the app now gets its value in .env.schema.',
    ]);
    const env = settings({ '.env': ['C'], '.env.local': ['D'] });
    expect(defaultsNotes(['A', 'B', 'C', 'D'], env, [])).toEqual([
      'No env file here sets A and B, so the app now gets their values in .env.schema.',
    ]);
  });

  it('names the environments in which no env file sets an item', () => {
    const env = settings({
      '.env.development': ['A', 'B', 'C', 'D'],
      '.env.staging.local': ['A', 'B'],
      '.env.production': ['A'],
    });
    expect(defaultsNotes(['A', 'B', 'C', 'D', 'E'], env, ['development', 'staging'])).toEqual([
      'In production, no env file sets B, so the app now gets its value in .env.schema.',
      'In production and staging, no env file sets C and D, so the app now gets their values in .env.schema.',
      'No env file here sets E, so the app now gets its value in .env.schema.',
    ]);
  });
});

const EXAMPLE_IN_USE: ExampleInUse = {
  name: '.env.default',
  environment: 'default',
  use: 'selected',
  texts: new Map([['A', '1']]),
};

describe('defaultsNotes with an example file that varlock loads too', () => {
  it('counts the values of the file in its environment', () => {
    expect(defaultsNotes(['A', 'B'], NO_VALUES, [], [EXAMPLE_IN_USE])).toEqual([
      'In development and production, no env file sets A, so the app now gets its value in .env.schema.',
      'No env file here sets B, so the app now gets its value in .env.schema.',
    ]);
  });

  // An import can be for one environment or for some of the items.
  it.each(['import', 'link', 'uncertain'] as const)(
    'does not count a file with the use %s',
    (use) => {
      expect(defaultsNotes(['A'], NO_VALUES, [], [{ ...EXAMPLE_IN_USE, use }])).toEqual([
        'No env file here sets A, so the app now gets its value in .env.schema.',
      ]);
    },
  );
});

describe('exampleFileNote', () => {
  it('says that the user can delete a file that varlock does not load', () => {
    expect(exampleFileNote('.env.example', undefined)).toBe(
      '.env.schema takes the place of .env.example, which you can delete.',
    );
  });

  it.each([
    ['selected', 'varlock loads it as an env file too, because `@currentEnv` can select it'],
    ['import', 'another file imports it'],
    ['link', 'an env file here is a link to it'],
  ] as const)('says to keep a file with the use %s', (use, reason) => {
    expect(exampleFileNote('.env.default', { ...EXAMPLE_IN_USE, use })).toBe(
      `Keep .env.default: ${reason}.`,
    );
  });

  it('names the environment when the shell can select it', () => {
    expect(exampleFileNote('.env.default', { ...EXAMPLE_IN_USE, use: 'uncertain' })).toBe(
      '.env.schema takes the place of .env.default. Delete that file only if no environment has the name `default`: varlock would load it there.',
    );
  });
});

describe('copiedValuesNote', () => {
  it('names the items that a public one gives to client code', () => {
    expect(copiedValuesNote(new Map())).toEqual([]);
    expect(copiedValuesNote(new Map([['APP_KEY', 'VITE_APP_KEY']]))).toEqual([
      'APP_KEY is public, because VITE_APP_KEY gives its value to client code. If it is a secret, remove VITE_APP_KEY, and replace the secret.',
    ]);
    const copied = new Map([
      ['APP_KEY', 'VITE_APP_KEY'],
      ['DSN', 'VITE_DSN'],
    ]);
    expect(copiedValuesNote(copied)).toEqual([
      'APP_KEY and DSN are public, because VITE_APP_KEY and VITE_DSN give their values to client code. If one of them is a secret, remove the variable for client code, and replace the secret.',
    ]);
  });
});

describe('environmentNote', () => {
  it('tells which commands load the env files of an environment', () => {
    expect(environmentNote(['.env.development', 'env/.env.production'], true)).toEqual([
      'The Vite commands load .env.development and env/.env.production in the Vite mode of the same name. The `vp dotenv` commands load them with `--env`, as in `vp dotenv check --env production`.',
    ]);
    expect(environmentNote(['.env.staging'], false)).toEqual([
      'The `vp dotenv` commands load .env.staging with `--env`, as in `vp dotenv check --env staging`.',
    ]);
    expect(environmentNote([], true)).toEqual([]);
  });
});

describe('secretWarnings', () => {
  it('warns about a public prefix and about a short value', () => {
    const env = {
      ...NO_VALUES,
      values: new Map([
        ['VITE_KEY', ['sk_live_51H8x9k2eZvKYlo2C']],
        ['DB_PASSWORD', ['hunter2']],
        ['EMPTY_KEY', []],
      ]),
    };
    const secrets = exposures(['sensitive', ['VITE_KEY', 'DB_PASSWORD', 'EMPTY_KEY']]);
    expect(secretWarnings(secrets, env, ['REACT_APP_'])).toEqual([
      expect.stringMatching(/^VITE_KEY has a public prefix/),
      expect.stringMatching(/^DB_PASSWORD has a short value\./),
    ]);
    expect(secretWarnings(exposures(['sensitive', ['EMPTY_KEY', 'OTHER_KEY']]), env, [])).toEqual(
      [],
    );
  });

  it('warns about a short value of an unclear item, which is a secret too', () => {
    const values = new Map([['DB_HOST', ['localhost', 'db.internal.shop.test']]]);
    const items = exposures(['unclear', ['DB_HOST', 'SHOP_ID']]);
    expect(secretWarnings(items, { ...NO_VALUES, values }, [])).toEqual([
      expect.stringMatching(/^DB_HOST has a short value\./),
    ]);
  });

  it('warns about a public variable with the name of a secret', () => {
    const values = new Map([['VITE_SHOW_PASSWORD', ['true']]]);
    const items = exposures(['public', ['VITE_APP_SECRET', 'VITE_API_KEY', 'VITE_SHOW_PASSWORD']]);
    expect(secretWarnings(items, { ...NO_VALUES, values }, ['VITE_'])).toEqual([
      'VITE_APP_SECRET has the name of a secret, but the prefix makes it public, so the build puts the value into client code. If it is a secret, use it only in server code, under a name without the prefix, and replace it.',
    ]);
  });
});

describe('trackedSecretsWarning', () => {
  it('names the files that Git has, and the secrets in them', () => {
    expect(trackedSecretsWarning([], ['A'], [])).toEqual([]);
    expect(trackedSecretsWarning(['.env'], ['API_KEY'], [])).toEqual([
      'Git does not ignore .env, which has the value of API_KEY. Add the file to .gitignore, or keep the value in a file that Git ignores. If a commit has it already, also run `git rm --cached .env`, and replace the secret.',
    ]);
    expect(trackedSecretsWarning(['.env', '.env.production'], names(9), [])).toEqual([
      'Git does not ignore .env and .env.production, which have the values of K1, K2, K3, K4, K5, K6, and 3 more. Add the files to .gitignore, or keep the values in a file that Git ignores. If a commit has them already, also run `git rm --cached .env .env.production`, and replace the secrets.',
    ]);
  });

  it('names the secrets whose value the new schema has too', () => {
    expect(trackedSecretsWarning(['.env.default'], ['API_KEY'], ['API_KEY'])).toEqual([
      'Git does not ignore .env.default, which has the value of API_KEY. Add the file to .gitignore, or keep the value in a file that Git ignores. Also remove the `@example` of API_KEY from .env.schema, which has the same value. If a commit has it already, also run `git rm --cached .env.default`, and replace the secret.',
    ]);
    expect(trackedSecretsWarning(['.env.default'], ['A', 'B', 'C'], ['A', 'B'])[0]).toContain(
      ' Also remove the `@example` of A and B from .env.schema, which has the same values. ',
    );
  });
});

describe('listsWarning', () => {
  it('names the variables whose text changes', () => {
    expect(listsWarning([])).toEqual([]);
    expect(listsWarning(['VITE_LANGS'])).toEqual([
      'varlock reads the value of VITE_LANGS as a list, which has another text. To keep the text, put it in single quotes.',
    ]);
    expect(listsWarning(['A', 'B'])).toEqual([
      'varlock reads the values of A and B as lists, which have other texts. To keep the text, put it in single quotes.',
    ]);
  });
});

describe('unloadableWarning', () => {
  it('says how to rename the files', () => {
    expect(unloadableWarning([], true)).toEqual([]);
    expect(unloadableWarning(['.env.prod.eu'], true)).toEqual([
      'varlock cannot load .env.prod.eu, because the name of an environment has no dot. Rename it and the Vite mode, as in .env.prod-eu.',
    ]);
    expect(unloadableWarning(['.env.a.b.c.local', '.env.prod.eu'], false)).toEqual([
      'varlock cannot load .env.a.b.c.local and .env.prod.eu, because the name of an environment has no dot. Rename them, as in .env.a-b-c.',
    ]);
  });
});

/** An item whose value comes from another file, as the value of `from`. */
function inFile(key: string, source: Omit<ChangedSource, 'key'>, from = key): ChangedItem {
  return { key, source: { key: from, ...source } };
}

describe('changedValuesWarning', () => {
  it('names the variables that have another value now, and the environment', () => {
    expect(changedValuesWarning([])).toEqual([]);
    const [warning] = changedValuesWarning([{ key: 'VITE_A' }], 'staging');
    expect(warning).toMatch(
      /^varlock reads VITE_A in the env files of staging in another way than Vite, so the app gets another value now\./,
    );
    expect(changedValuesWarning([{ key: 'VITE_A' }, { key: 'VITE_B' }])[0]).toMatch(
      /^varlock reads VITE_A and VITE_B in another way than Vite, so the app gets other values now\./,
    );
  });

  it('names the file that only one of varlock and Vite loads', () => {
    expect(changedValuesWarning([inFile('VITE_A', { taken: '.env.dev' })])).toEqual([
      'varlock takes VITE_A from .env.dev, which Vite loads only in the mode `dev`, so the app gets another value now.',
    ]);
    expect(changedValuesWarning([inFile('VITE_A', { taken: '../.env.dev' })])).toEqual([
      'varlock takes VITE_A from ../.env.dev, which Vite does not load, so the app gets another value now.',
    ]);
    expect(changedValuesWarning([inFile('VITE_A', { taken: '.env.dev' })], 'staging')).toEqual([
      'varlock takes VITE_A from .env.dev, which Vite does not load in the mode `staging`, so the app gets another value now.',
    ]);
    const both = { taken: '.env.dev', left: '.env.staging' };
    expect(changedValuesWarning([inFile('VITE_A', both)], 'staging')).toEqual([
      'varlock takes VITE_A from .env.dev, and not from .env.staging as Vite does in the mode `staging`, so the app gets another value now.',
    ]);
    expect(changedValuesWarning([inFile('VITE_A', { left: '.env.local' })])).toEqual([
      'varlock does not take VITE_A from .env.local, as Vite does, so the app gets another value now.',
    ]);
  });

  it('has one warning for each reason', () => {
    const taken = '.env.dev';
    expect(
      changedValuesWarning([
        inFile('VITE_A', { taken }),
        { key: 'VITE_B' },
        inFile('VITE_C', { taken: 'shared.env' }),
        inFile('VITE_URL', { taken }, 'HOST'),
        inFile('VITE_URL_2', { taken }, 'HOST'),
      ]),
    ).toEqual([
      'varlock takes VITE_A and HOST from .env.dev, which Vite loads only in the mode `dev`, so the app gets other values of VITE_A, VITE_URL, and VITE_URL_2 now.',
      'varlock takes VITE_C from shared.env, which Vite does not load, so the app gets another value now.',
      expect.stringMatching(/^varlock reads VITE_B in another way than Vite/),
    ]);
  });
});

describe('loadErrorWarning', () => {
  it('names the items with an error, and not the text, which can have a part of a value', () => {
    const graph = {
      config: {},
      errors: { configItems: { A: 'ref(): invalid dependency: word1', B: 'Value is empty' } },
    };
    const [warning] = loadErrorWarning(graph, 'production');
    expect(warning).toMatch(
      /^varlock reports errors for A and B in the env files of production\. Run `vp dotenv check --env production` to see them\. Put a value with a plain `\$` in single quotes\./,
    );
    expect(warning).not.toContain('word1');
    const call = { config: {}, errors: { configItems: { A: 'Unknown resolver function: fn()' } } };
    expect(loadErrorWarning(call)).toEqual([
      'varlock reports errors for A. Run `vp dotenv check` to see them. Put a text with `(` in single quotes, or varlock runs it as a function.',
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
