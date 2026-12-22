import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RunCommandResult } from '../../utils/command.ts';
import { environmentsOf, findEnvFiles, readEnvFiles } from '../env-files.ts';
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
    write('.env.sample', '.env.example', '.env.example.local');
    fs.mkdirSync(path.join(dir, '.env.d'));
    const files = findEnvFiles(dir);
    expect(files).toEqual({
      loaded: ['.env', '.env.local', '.env.production', '.env.staging.local'],
      examples: ['.env.example', '.env.example.local', '.env.sample'],
      directories: ['.env.d'],
    });
    expect(environmentsOf(files)).toEqual(['production', 'staging']);
  });

  it('leaves out templates, backups, encrypted files, and other formats', () => {
    write('.env.template', '.env.dist', '.env.bak', '.env.production.bak', '.env.old');
    write('.env.keys', '.env.vault', '.env.enc', '.env.sops', '.env.gpg', '.env.json');
    write('.env.md', '.env.d.ts', '.envrc', '.environment', 'env');
    expect(findEnvFiles(dir)).toEqual({ loaded: [], examples: [], directories: [] });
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

describe('readEnvFiles', () => {
  const NO_FILES = { loaded: [], examples: [], directories: [] };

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
    expect(env.problems).toEqual([]);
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
