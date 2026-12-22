import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RunCommandResult } from '../../utils/command.ts';
import type { EnvFiles } from '../env-files.ts';
import {
  environmentsOf,
  findEnvFiles,
  localEnvFiles,
  readEnvFiles,
  withoutSourceLines,
} from '../env-files.ts';
import type { LoadedEnvGraph } from '../integration.ts';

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

/** A varlock CLI that answers `load --path <name>` from `files`. */
function varlock(files: Record<string, Partial<LoadedEnvGraph> | string>) {
  return async (argv: ReadonlyArray<string>): Promise<RunCommandResult> => {
    const answer = files[argv[argv.indexOf('--path') + 1]];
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
    const file = argv[argv.indexOf('--path') + 1];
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
        const file = argv[argv.indexOf('--path') + 1];
        copies.push(file);
        const [, value] = /PORT=(\d)/.exec(fs.readFileSync(file, 'utf8')) ?? [];
        return await varlock({ [file]: { config: { PORT: { value } } } })(argv);
      },
    );
    expect(copies.map((file) => path.basename(file))).toEqual(['.env.example', '.env.example']);
    expect(copies.map((file) => path.dirname(file))).not.toContain(dir);
    expect(copies.map((file) => fs.existsSync(file))).toEqual([false, false]);
    expect(env.examples.get('PORT')).toBe('1');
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
