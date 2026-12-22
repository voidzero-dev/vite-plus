import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RunCommandResult } from '../../utils/command.ts';
import { environmentsOf, findEnvFiles, readEnvFiles, skippedFiles } from '../env-files.ts';
import type { LoadedEnvGraph } from '../integration.ts';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-files-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(...names: Array<string>) {
  for (const name of names) {
    fs.writeFileSync(path.join(dir, name), '');
  }
}

describe('findEnvFiles', () => {
  it('finds the files that varlock loads, and the example files', () => {
    write('.env', '.env.local', '.env.schema', '.env.production', '.env.staging.local');
    write('.env.sample', '.env.example-prod', '.env.example', '.env.example.local');
    fs.mkdirSync(path.join(dir, '.env.d'));
    const files = findEnvFiles(dir);
    expect(files).toMatchObject({
      loaded: ['.env', '.env.local', '.env.production', '.env.staging.local'],
      // `varlock init` copies the first one.
      examples: ['.env.example', '.env.example.local', '.env.sample', '.env.example-prod'],
      directories: ['.env.d'],
    });
    expect(environmentsOf(files)).toEqual(['production', 'staging']);
  });

  it('finds the other files, whose names `varlock init` also reads', () => {
    write('.env.template', '.env.vault', '.env.example', '.env', '.env.schema', '.env.md');
    expect(findEnvFiles(dir).others).toEqual(['.env.template', '.env.vault']);
  });

  it('leaves out templates, backups, encrypted files, and other formats', () => {
    write('.env.template', '.env.dist', '.env.bak', '.env.production.bak', '.env.old');
    write('.env.keys', '.env.vault', '.env.enc', '.env.sops', '.env.gpg', '.env.json');
    write('.env.md', '.env.d.ts', '.envrc', '.environment', 'env');
    expect(findEnvFiles(dir)).toMatchObject({ loaded: [], examples: [], directories: [] });
  });
});

describe('skippedFiles', () => {
  it('finds the files that `varlock init` could not read, also in colored output', () => {
    const file = path.join(dir, '.env.example.docker');
    const output = `\nUnable to parse \u001B[36m📂 ${file}\u001B[39m\nThis file will be skipped.\n`;
    const names = ['.env.example', '.env.example.docker'];
    expect(skippedFiles(output, names)).toEqual(['.env.example.docker']);
    expect(skippedFiles('Your .env.example has been used', names)).toEqual([]);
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

describe('readEnvFiles', () => {
  const NO_FILES = { loaded: [], examples: [], others: [], directories: [] };

  it('reads each file on its own, so no value hides another', async () => {
    const env = await readEnvFiles(
      {
        ...NO_FILES,
        loaded: ['.env', '.env.production'],
        examples: ['.env.example', '.env.sample'],
      },
      varlock({
        '.env': { config: { PORT: { value: 3000 }, LIST: { value: [1], envStr: '[1]' } } },
        '.env.production': { config: { PORT: { value: '0080' }, EMPTY: {} } },
        '.env.example': { config: { PORT: { value: 1 }, KEY: {} } },
        '.env.sample': { config: { PORT: { value: 2 }, OTHER: { value: 'a' } } },
      }),
    );
    expect(Object.fromEntries(env.values)).toEqual({
      PORT: ['3000', '0080'],
      LIST: ['[1]'],
      EMPTY: [''],
    });
    // The first example file wins, as in `varlock init`.
    expect(Object.fromEntries(env.examples)).toEqual({ PORT: '1', KEY: '', OTHER: 'a' });
    expect(Object.fromEntries(env.sources)).toEqual({
      PORT: ['.env', '.env.production'],
      LIST: ['.env'],
    });
    expect(env.problems).toEqual([]);
  });

  it('reads the values of the files, and not those of the shell', async () => {
    const { values, examples } = await readEnvFiles(
      { ...NO_FILES, loaded: ['.env'], examples: ['.env.example'] },
      varlockWithShellValue,
    );
    expect(Object.fromEntries(values)).toEqual({ API_KEY: ['your-key'], PORT: ['1'] });
    expect(Object.fromEntries(examples)).toEqual({ API_KEY: 'your-key', PORT: '1' });
  });

  it('gives varlock only the example files that it can load', async () => {
    const examples = ['.env.example.docker', '.env.example.local', '.env.sample.test.txt'];
    const { examples: values, problems } = await readEnvFiles(
      { ...NO_FILES, examples },
      varlock({
        '.env.example.docker': 'Unable to load',
        '.env.example.local': { config: { PORT: { value: 1 } } },
        '.env.sample.test.txt': 'Unable to load',
      }),
    );
    expect(Object.fromEntries(values)).toEqual({ PORT: '1' });
    expect(problems).toEqual([]);
  });

  it('gives the position of a parse error, and no line of the file', async () => {
    const reason = '.env: Parse error: Expected "=" but "#" found.';
    const errors = { errors: { root: [reason] } };
    const load = async (argv: ReadonlyArray<string>) => {
      const result = await varlock({ '.env': errors })(argv);
      const stderr = `📂 ${path.join(dir, '.env')}:2:3\nPASSWORD hunter2\n--^\n`;
      return { ...result, exitCode: 1, stderr: Buffer.from(stderr) };
    };
    const { problems } = await readEnvFiles({ ...NO_FILES, loaded: ['.env'] }, load);
    expect(problems).toEqual(['.env:2:3: Expected "=" but "#" found.']);
  });

  it('names a byte order mark, which editors do not show', async () => {
    const reason = String.raw`.env: Parse error: Expected "#" but "\u{FEFF}" found.`;
    const { problems } = await readEnvFiles(
      { ...NO_FILES, loaded: ['.env'] },
      varlock({ '.env': { errors: { root: [reason] } } }),
    );
    expect(problems).toEqual(['.env starts with a byte order mark. Save it as UTF-8 without one.']);
  });

  it('reports a file for which varlock prints no graph', async () => {
    const { problems } = await readEnvFiles(
      { ...NO_FILES, examples: ['.env.example'] },
      varlock({ '.env.example': 'EACCES: permission denied' }),
    );
    expect(problems).toEqual(['.env.example: varlock cannot read this file.']);
  });
});
