import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunCommandResult } from '../../utils/command.ts';
import type { EnvFiles, ExampleInUse, RunVarlock } from '../env-files.ts';
import {
  environmentsOf,
  examplesInUse,
  findEnvFiles,
  localEnvFiles,
  possibleEnvironmentFiles,
  readEnvFiles,
  selectsEnvironment,
  withoutSourceLines,
} from '../env-files.ts';
import type { LoadedEnvGraph } from '../integration.ts';
import { wholeImports } from '../schema-header.ts';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-files-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Write `files`, by name. */
function write(files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
}

/** Write empty files with `names`. */
function touch(...names: Array<string>) {
  write(Object.fromEntries(names.map((name) => [name, ''])));
}

describe('findEnvFiles', () => {
  it('finds the files that varlock loads, and the example files', () => {
    touch('.env', '.env.local', '.env.schema', '.env.production', '.env.staging.local');
    touch('.env.template', '.env.sample', '.env.example-prod', '.env.example');
    fs.mkdirSync(path.join(dir, '.env.d'));
    const files = findEnvFiles(dir);
    expect(files).toEqual({
      loaded: ['.env', '.env.local', '.env.production', '.env.staging.local'],
      examples: ['.env.example', '.env.sample', '.env.template', '.env.example-prod'],
      directories: ['.env.d'],
      unloadable: [],
    });
    expect(environmentsOf(files)).toEqual(['production', 'staging']);
  });

  it('finds the files of an environment with a dot in its name, which varlock cannot load', () => {
    touch('.env.prod.eu', '.env.prod.eu.local', '.env.prod-eu', '.env.a.b.c');
    touch('.env.local.bak', '.env.prod.eu.old', '.env.prod.d.ts', '.env.prod.eu.example');
    expect(findEnvFiles(dir)).toMatchObject({
      loaded: ['.env.prod-eu'],
      unloadable: ['.env.a.b.c', '.env.prod.eu', '.env.prod.eu.local'],
    });
  });

  it('prefers the example file for each use of the project', () => {
    touch('.env.docker.example', '.env.local.example', '.env.dist', '.env.defaults');
    touch('.env.example.local', '.env.local.sample', '.env.test_example');
    expect(findEnvFiles(dir)).toEqual({
      loaded: [],
      examples: [
        '.env.dist',
        '.env.defaults',
        '.env.local.example',
        '.env.local.sample',
        '.env.docker.example',
        '.env.example.local',
        '.env.test_example',
      ],
      directories: [],
      unloadable: [],
    });
  });

  it('leaves out backups, encrypted files, and other formats', () => {
    touch('.env.bak', '.env.production.bak', '.env.old', '.env.keys', '.env.vault', '.env.enc');
    touch('.env.sops', '.env.gpg', '.env.json', '.env.md', '.env.example.md', '.env.d.ts');
    touch('.envrc', '.environment', 'env');
    expect(findEnvFiles(dir)).toEqual({
      loaded: [],
      examples: [],
      directories: [],
      unloadable: [],
    });
  });
});

describe('localEnvFiles', () => {
  it('reads the plain values of the files for this machine, of each environment', () => {
    write({
      '.env': 'A=1\n',
      '.env.local': 'B="two" # two\nC=exec("op read x")\nD=$B\nG=[1, 2]\nH="[1, 2]"\n',
      '.env.production.local': 'E=5\n',
      '.env.test': 'F=6\n',
    });
    const files = localEnvFiles(dir).map(({ file, variables }) => [
      path.basename(file),
      Object.fromEntries(variables ?? []),
    ]);
    expect(files).toEqual([
      ['.env.local', { B: 'two', C: undefined, D: undefined, G: undefined, H: '[1, 2]' }],
      ['.env.production.local', { E: '5' }],
    ]);
  });

  it('reads a value in quotes as varlock does', () => {
    const json = String.raw`"{\"token\":\"a\"}"`;
    const pem = '"""\n-----BEGIN KEY-----\nabc\n"""';
    write({ '.env.local': `A='pa$$word'\nB='kQ(7'\nC=${json}\nD=${pem}\nE='$A'\nF="$A"\n` });
    expect(Object.fromEntries(localEnvFiles(dir)[0].variables ?? [])).toEqual({
      A: 'pa$$word',
      B: 'kQ(7',
      C: '{"token":"a"}',
      D: '\n-----BEGIN KEY-----\nabc\n',
      E: '$A',
    });
  });

  // Windows needs a privilege for a symbolic link and has no such file modes.
  // The root user can read every file.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'knows no values of a file that this user cannot read, and skips a link without its target',
    () => {
      write({ '.env.production.local': 'E=5\n' });
      fs.chmodSync(path.join(dir, '.env.production.local'), 0o000);
      fs.symlinkSync('../.env.local', path.join(dir, '.env.local'));
      expect(localEnvFiles(dir)).toEqual([
        { file: path.join(dir, '.env.production.local'), variables: undefined },
      ]);
    },
  );
});

/** The output of varlock for a parse error in `file`, with the `source` lines below the position. */
function parseErrorOutput(file: string, source: string): string {
  return `Error(s) in ${file}\n\n- Parse error: Expected "="\n\n📂 ${file}:2:8\n${source}\nMore text\n`;
}

describe('withoutSourceLines', () => {
  it('removes the lines of an env file, and keeps those of the schema', () => {
    const local = path.join(dir, '.env.local');
    expect(withoutSourceLines(parseErrorOutput(local, 'API_KEY sk_live_1\n-------^\n'))).toBe(
      parseErrorOutput(local, ''),
    );
    const schema = parseErrorOutput(path.join(dir, '.env.schema'), 'API_KEY\n-------^\n');
    expect(withoutSourceLines(schema)).toBe(schema);
    // The last line can have no line break.
    expect(withoutSourceLines('📂 .env:1:1\nsecret\n^')).toBe('📂 .env:1:1\n');
  });
});

/** The env file that `load --path <file>` of varlock reads. An example has an entry in a directory with its name. */
function loadedName(argv: ReadonlyArray<string>): string {
  const file = argv[argv.indexOf('--path') + 1];
  return path.isAbsolute(file) ? path.basename(path.dirname(file)) : file;
}

/** A varlock CLI that answers `load` from `files`, by name. */
function varlock(files: Record<string, Partial<LoadedEnvGraph> | string>) {
  return async (argv: ReadonlyArray<string>): Promise<RunCommandResult> => {
    const answer = files[loadedName(argv)];
    const [stdout, stderr] =
      typeof answer === 'string' ? ['', answer] : [JSON.stringify({ config: {}, ...answer }), ''];
    return await Promise.resolve({
      exitCode: 0,
      stdout: Buffer.from(stdout),
      stderr: Buffer.from(stderr),
    });
  };
}

/** A varlock CLI in a shell that has `API_KEY`, which wins over the value in a file. */
async function varlockWithShellValue(
  argv: ReadonlyArray<string>,
  without: ReadonlyArray<string> = [],
): Promise<RunCommandResult> {
  const graph: Partial<LoadedEnvGraph> = without.includes('API_KEY')
    ? { config: { API_KEY: { value: 'your-key' }, PORT: { value: 1 } } }
    : { config: { API_KEY: { value: 'secret of the shell' } }, overrideKeys: ['API_KEY'] };
  return await varlock({ '.env': graph, '.env.example': graph })(argv);
}

/** A varlock CLI that cannot parse a file, for `reason`, at `position` in `stderr`. */
function varlockWithParseError(reason: string, position = '') {
  return async (argv: ReadonlyArray<string>): Promise<RunCommandResult> => {
    const file = loadedName(argv);
    const root = [`../a/${file}: Parse error: ${reason}`];
    const result = await varlock({ [file]: { errors: { root } } })(argv);
    const stderr =
      position === '' ? '' : `\n📂 ${path.join(dir, file)}:${position}\nhunter2\n--^\n`;
    return { ...result, exitCode: 1, stderr: Buffer.from(stderr) };
  };
}

describe('readEnvFiles', () => {
  const NO_FILES: EnvFiles = { loaded: [], examples: [], directories: [], unloadable: [] };

  it('reads each file on its own, so no value hides another', async () => {
    write({
      '.env': "PORT=3000\nLIST=[1]\nQUOTED='[1]'\n",
      '.env.production': 'PORT=0080\nEMPTY=""\n',
      '.env.example': '# The port\nPORT=1\nKEY=\n',
      '.env.sample': 'PORT=2\nOTHER=a\n',
    });
    const env = await readEnvFiles(
      dir,
      {
        ...NO_FILES,
        loaded: ['.env', '.env.production'],
        examples: ['.env.example', '.env.sample'],
      },
      varlock({
        '.env': {
          config: {
            PORT: { value: 3000 },
            LIST: { value: [1], envStr: '1' },
            QUOTED: { value: '[1]' },
            // A value refers to it.
            VARLOCK_ENV: { value: 'development' },
          },
        },
        '.env.production': { config: { PORT: { value: '0080' }, EMPTY: {} } },
        '.env.example': { config: { PORT: { value: 1 }, KEY: {} } },
        '.env.sample': { config: { PORT: { value: 2 }, OTHER: { value: 'a' } } },
      }),
    );
    expect(Object.fromEntries(env.values)).toEqual({
      PORT: ['3000', '0080'],
      LIST: ['1'],
      QUOTED: ['[1]'],
      EMPTY: [],
    });
    expect(env.texts).toEqual(
      new Map([
        [
          'PORT',
          new Map([
            ['.env', '3000'],
            ['.env.production', '0080'],
          ]),
        ],
        ['LIST', new Map([['.env', '[1]']])],
        ['QUOTED', new Map([['.env', "'[1]'"]])],
        ['EMPTY', new Map([['.env.production', '""']])],
      ]),
    );
    expect(env.lists).toEqual(['LIST']);
    // The first example file wins.
    expect(Object.fromEntries(env.examples)).toEqual({ PORT: '1', KEY: '', OTHER: 'a' });
    expect(env.problems).toEqual([]);
  });

  it('reads the values of the files, and not those of the shell', async () => {
    const { values, examples } = await readEnvFiles(
      dir,
      { ...NO_FILES, loaded: ['.env'], examples: ['.env.example'] },
      varlockWithShellValue,
    );
    expect(Object.fromEntries(values)).toEqual({ API_KEY: ['your-key'], PORT: ['1'] });
    expect(Object.fromEntries(examples)).toEqual({ API_KEY: 'your-key', PORT: '1' });
  });

  it('gives varlock a copy of a file whose name it does not load', async () => {
    write({ '.env.local.example': 'PORT=1\n', '.env.example.docker': 'PORT=2\nKEY=\n' });
    const copies: Array<string> = [];
    const env = await readEnvFiles(
      dir,
      { ...NO_FILES, examples: ['.env.local.example', '.env.example.docker'] },
      async (argv) => {
        const entry = argv[argv.indexOf('--path') + 1];
        const [target] = wholeImports(fs.readFileSync(entry, 'utf8'));
        const copy = path.resolve(path.dirname(entry), target);
        copies.push(copy);
        const [, value] = /PORT=(\d)/.exec(fs.readFileSync(copy, 'utf8')) ?? [];
        return await varlock({ [loadedName(argv)]: { config: { PORT: { value } } } })(argv);
      },
    );
    expect(copies.map((file) => path.basename(file))).toEqual(['.env.copy', '.env.copy']);
    expect(copies.map((file) => path.dirname(file))).not.toContain(dir);
    expect(copies.map((file) => fs.existsSync(file))).toEqual([false, false]);
    expect(env.examples.get('PORT')).toBe('1');
  });

  it('gives varlock an example file as an import, which runs no generator of it', async () => {
    write({ '.env.example': '# @generateTsTypes(path=env.d.ts)\n# ---\nPORT=1\n', 'env.d.ts': '' });
    let entry = '';
    const { examples, replaced } = await readEnvFiles(
      dir,
      { ...NO_FILES, examples: ['.env.example'] },
      async (argv) => {
        entry = fs.readFileSync(argv[argv.indexOf('--path') + 1], 'utf8');
        return await varlock({ '.env.example': { config: { PORT: { value: 1 } } } })(argv);
      },
    );
    expect(replaced).toEqual([]);
    const example = path.relative(path.parse(dir).root, path.join(dir, '.env.example'));
    expect(wholeImports(entry)).toEqual([`/${example.replaceAll(path.sep, '/')}`]);
    expect(examples.get('PORT')).toBe('1');
  });

  it.each([
    [
      '.env',
      '# @generateTsTypes(path=env.d.ts)',
      '.env: `@generateTsTypes(...)` would replace your env.d.ts. Remove it: .env.schema writes the types.',
    ],
    [
      '.env',
      '# @generatePythonEnv(path=env.d.ts)',
      '.env: `@generatePythonEnv(...)` would replace your env.d.ts. Change its `path`, for example to env.varlock.d.ts.',
    ],
    [
      '.env',
      '# @generatePythonEnv(path=$OUT)',
      '.env: `@generatePythonEnv(...)` can replace one of your files, because Vite+ cannot read its `path`. Use a plain `path`.',
    ],
    [
      '.env.example',
      '# @generateTsTypes(path=env.d.ts, executeWhenImported=true)',
      '.env.example: `@generateTsTypes(...)` would replace your env.d.ts. Remove it: .env.schema writes the types.',
    ],
    [
      '.env.example',
      '# @generatePythonEnv(path=env.d.ts, executeWhenImported="true")',
      '.env.example: `@generatePythonEnv(...)` would replace your env.d.ts. Change its `path`, for example to env.varlock.d.ts.',
    ],
  ])(
    'runs no varlock when %s with %j replaces a file of the user',
    async (name, header, reason) => {
      write({ [name]: `${header}\n# ---\nPORT=1\n`, '.env.local': 'KEY=1\n', 'env.d.ts': 'mine' });
      const load = vi.fn<RunVarlock>();
      const example = name === '.env.example';
      const { replaced } = await readEnvFiles(
        dir,
        {
          ...NO_FILES,
          loaded: example ? [] : [name, '.env.local'],
          examples: example ? [name] : [],
        },
        load,
      );
      expect(replaced).toEqual([reason]);
      expect(load).not.toHaveBeenCalled();
    },
  );

  it.each(['.env', '.env.example'])(
    'runs no varlock when an import of %s replaces a file of the user',
    async (name) => {
      const shared = '# @generateTsTypes(path=env.d.ts, executeWhenImported=true)\n# ---\n';
      write({ [name]: '# @import(./.env.shared)\n# ---\nPORT=1\n', '.env.shared': shared });
      write({ 'env.d.ts': 'mine' });
      const files = name === '.env' ? { loaded: [name] } : { examples: [name] };
      const load = vi.fn<RunVarlock>();
      const { replaced } = await readEnvFiles(dir, { ...NO_FILES, ...files }, load);
      expect(replaced).toEqual([
        expect.stringMatching(
          /^\.env\.shared: `@generateTsTypes\(\.\.\.\)` would replace your env/,
        ),
      ]);
      expect(load).not.toHaveBeenCalled();
    },
  );

  it.each(['.env', '.env.example'])('reads %s with a generator that no load runs', async (name) => {
    const header = '# @generateTsTypes(path=env.d.ts, executeWhenImported=true, auto=false)';
    write({ [name]: `${header}\n# ---\nPORT=1\n`, 'env.d.ts': 'mine' });
    const files =
      name === '.env'
        ? { ...NO_FILES, loaded: [name] }
        : { ...NO_FILES, loaded: [], examples: [name] };
    const { replaced, problems } = await readEnvFiles(dir, files, varlock({}));
    expect(replaced).toEqual([]);
    expect(problems).toEqual([]);
  });

  it('names only the example file when varlock cannot import it', async () => {
    const { problems } = await readEnvFiles(
      dir,
      { ...NO_FILES, examples: ['.env.example'] },
      async (argv) => {
        const entry = path.relative(dir, argv[argv.indexOf('--path') + 1]);
        const root = [`${entry}: Import path does not exist: /app/.env.example`];
        return await varlock({ '.env.example': { errors: { root } } })(argv);
      },
    );
    expect(problems).toEqual(['.env.example: Import path does not exist: /app/.env.example']);
  });

  it('gives the position of a parse error, and no line of the file', async () => {
    write({ '.env': 'A=1\nPASSWORD hunter2\n' });
    const { problems } = await readEnvFiles(
      dir,
      { ...NO_FILES, loaded: ['.env'] },
      varlockWithParseError('Expected "=" but "#" found.', '2:9'),
    );
    expect(problems).toEqual(['.env:2:9: Expected "=" but "#" found.']);
  });

  it('says how to keep a text that varlock cannot read as a value', async () => {
    write({ '.env.local.example': 'VITE_TITLE=[DEV] Shop\n' });
    const { problems } = await readEnvFiles(
      dir,
      { ...NO_FILES, examples: ['.env.local.example'] },
      varlockWithParseError('Expected end of input but "S" found.', '1:18'),
    );
    expect(problems).toEqual([
      '.env.local.example:1:18: Expected end of input but "S" found. Put the value in single quotes to keep its text.',
    ]);
  });

  it('gives no advice about quotes for a value that has some', async () => {
    write({ '.env': "VITE_TITLE='it''s'\n" });
    const { problems } = await readEnvFiles(
      dir,
      { ...NO_FILES, loaded: ['.env'] },
      varlockWithParseError('Expected end of input but "\'" found.', '1:16'),
    );
    expect(problems).toEqual(['.env:1:16: Expected end of input but "\'" found.']);
  });

  it('names a byte order mark, which editors do not show', async () => {
    write({ '.env': '\uFEFFA=1\n' });
    const { problems } = await readEnvFiles(
      dir,
      { ...NO_FILES, loaded: ['.env'] },
      varlockWithParseError(String.raw`Expected "#" but "\u{FEFF}" found.`, '1:1'),
    );
    expect(problems).toEqual(['.env starts with a byte order mark. Save it as UTF-8 without one.']);
  });

  it('reports a file for which varlock prints no graph', async () => {
    const { problems } = await readEnvFiles(
      dir,
      { ...NO_FILES, examples: ['.env.example'] },
      varlock({ '.env.example': 'EACCES: permission denied' }),
    );
    expect(problems).toEqual(['.env.example: varlock cannot read this file.']);
  });
});

/** The example files in use, after a load of the files `loaded`. */
function inUse(...loaded: Array<string>) {
  const paths = loaded.map((name) => path.join(dir, name));
  return examplesInUse(dir, findEnvFiles(dir), paths);
}

describe('examplesInUse', () => {
  const DEFAULT = '# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=default\nVITE_NAME=Demo\nTOKEN=\n';
  const COMPUTED = '# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=fallback($STAGE, development)\n';
  const example: ExampleInUse = {
    name: '.env.default',
    environment: 'default',
    use: 'selected',
    texts: new Map([
      ['APP_ENV', 'default'],
      ['VITE_NAME', 'Demo'],
    ]),
  };

  beforeEach(() => {
    vi.stubEnv('APP_ENV', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('finds no example file without a `@currentEnv` and without an import', () => {
    write({ '.env.example': 'APP_ENV=dev\n', '.env.default': '', '.env': '' });
    write({ '.env.schema': 'APP_ENV=default\n' });
    expect(inUse('.env.schema', '.env')).toEqual([]);
  });

  it('finds the file of an environment that `@currentEnv` selects', () => {
    write({ '.env.schema': DEFAULT, '.env.default': DEFAULT });
    expect(inUse('.env.schema', '.env.default')).toEqual([example]);
    // Without this file, as in a new clone, the environment is `default`.
    write({ '.env.local': 'APP_ENV=dev\n' });
    expect(inUse('.env.schema', '.env.local')).toEqual([example]);
    fs.renameSync(path.join(dir, '.env.default'), path.join(dir, '.env.default.local'));
    expect(inUse()).toEqual([{ ...example, name: '.env.default.local' }]);
  });

  it.each([
    ['a value that varlock computes', COMPUTED],
    ['no value, which the shell of a deployment has', COMPUTED.replace(/fallback.*/, '')],
    ['another value, over which the shell wins', COMPUTED.replace(/fallback.*/, 'development')],
  ])('is not certain about an environment with %s', (_name, schema) => {
    write({ '.env.schema': schema, '.env.default': DEFAULT, '.env.default.docker': '' });
    expect(inUse('.env.schema')).toEqual([{ ...example, use: 'uncertain' }]);
  });

  it.each([
    ['a value that varlock computes', COMPUTED],
    ['the branch in Git', '# @currentEnv=$VARLOCK_BRANCH\n# ---\nPORT=\n'],
  ])('is certain about %s after a load of the file', (_name, schema) => {
    vi.stubEnv('VARLOCK_BRANCH', undefined);
    write({ '.env.schema': schema, '.env.default': DEFAULT });
    expect(inUse('.env.schema')).toEqual([{ ...example, use: 'uncertain' }]);
    expect(inUse('.env.schema', '.env.default')).toEqual([example]);
  });

  it.each([
    ['without a `@currentEnv`', ''],
    ['with an environment that only varlock knows', COMPUTED],
  ])('finds the file that an env file imports, %s', (_name, schema) => {
    write({ '.env.schema': schema, '.env.default': 'APP_ENV=default\nVITE_NAME=Demo\n' });
    write({ '.env.production': '# @import(./.env.default)\n# ---\n' });
    expect(inUse('.env.schema')).toEqual([{ ...example, use: 'import' }]);
    write({ '.env': '# @import(./.env.default)\n# ---\n' });
    expect(inUse('.env.schema', '.env.default', '.env')).toEqual([{ ...example, use: 'import' }]);
  });

  it.each([
    ['the import leaves out', '# @import(./.env.default, pick=[VITE_NAME])\n# ---\n'],
    ['the env file sets itself', '# @import(./.env.default)\n# ---\nAPP_ENV=dev\nVITE_NAME=\n'],
  ])('has no value for an item that %s', (_name, env) => {
    write({ '.env.schema': '', '.env.default': 'APP_ENV=default\nVITE_NAME=Demo\n', '.env': env });
    const texts = new Map([['VITE_NAME', 'Demo']]);
    expect(inUse('.env.schema', '.env.default', '.env')).toEqual([
      { ...example, use: 'import', texts },
    ]);
    // In production, the file gives this item its value.
    write({ '.env.production': '# @import(./.env.default)\n# ---\n' });
    expect(inUse('.env.schema')).toEqual([{ ...example, use: 'import' }]);
  });

  it.skipIf(process.platform === 'win32')('finds the file that an env file links to', () => {
    write({ '.env.schema': '', '.env.default': 'APP_ENV=default\nVITE_NAME=Demo\n' });
    fs.symlinkSync('.env.default', path.join(dir, '.env'));
    expect(inUse('.env.schema', '.env')).toEqual([{ ...example, use: 'link' }]);
  });

  it.skipIf(process.platform === 'win32')('does not count an example file that is the link', () => {
    write({ '.env.schema': '', '.env': 'APP_ENV=a\n' });
    fs.symlinkSync('.env', path.join(dir, '.env.default'));
    expect(inUse('.env.schema', '.env')).toEqual([]);
  });
});

/** Whether a `@currentEnv` always selects the environment of the schema in `dir`. */
function selects() {
  return selectsEnvironment([{ file: path.join(dir, '.env.schema'), directory: dir }]);
}

describe('selectsEnvironment', () => {
  const SELECTOR = '# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=dev\nPORT=1\n';

  beforeEach(() => {
    write({ '.env.schema': 'PORT=\n', '.env.production': 'PORT=80\n' });
    fs.mkdirSync(path.join(dir, 'shared'));
  });

  it.each(['.env.schema', '.env', '.env.local'])('finds the `@currentEnv` in %s', (name) => {
    expect(selects()).toBe(false);
    write({ [name]: SELECTOR });
    expect(selects()).toBe(true);
  });

  it.each([
    ['.env', 'shared/.env.schema'],
    ['.env.local', 'shared/.env'],
    ['.env.schema', 'shared/.env.local'],
  ])('finds the one that an import in %s brings from %s', (name, imported) => {
    write({ [imported]: SELECTOR, [name]: '# @import(./shared/)\n# ---\n' });
    expect(selects()).toBe(true);
    write({ [name]: '# @import(./shared/, pick=[APP_ENV])\n# ---\n' });
    expect(selects()).toBe(true);
    write({ [name]: '# @import(./shared/, pick=[PORT])\n# ---\n' });
    expect(selects()).toBe(false);
  });

  it('leaves out a file that varlock does not load each time', () => {
    // varlock loads this one only for its own environment.
    write({ '.env.production': SELECTOR });
    expect(selects()).toBe(false);
    write({ '.env': `# @disable\n${SELECTOR}` });
    expect(selects()).toBe(false);
  });

  it('leaves out the env files next to a schema that varlock loads alone', () => {
    write({ '.env': SELECTOR });
    const file = path.join(dir, '.env.schema');
    expect(selectsEnvironment([{ file, directory: undefined }])).toBe(false);
  });

  it('ends for files that import each other', () => {
    write({ '.env': '# @import(./shared/)\n# ---\n' });
    write({ 'shared/.env': '# @import(../)\n# ---\n' });
    expect(selects()).toBe(false);
  });
});

it.skipIf(process.platform === 'win32')('names an env file that is a named pipe', () => {
  write({ '.env.schema': 'PORT=\n' });
  // 1Password makes one for a file with secrets, and a read of it does not end here.
  execFileSync('mkfifo', [path.join(dir, '.env.production')]);
  const entry = { file: path.join(dir, '.env.schema'), directory: dir };
  expect(possibleEnvironmentFiles([entry])).toEqual([path.join(dir, '.env.production')]);
});
