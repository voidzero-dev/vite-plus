import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RunCommandResult } from '../../utils/command.ts';
import { namesInCode } from '../code-names.ts';
import { isVarlockDraft } from '../varlock-draft.ts';

let dir: string;
let schema: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-code-'));
  schema = path.join(dir, '.env.schema');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A varlock CLI whose `audit` prints `stderr`, and needs a schema with an item. */
function varlock(stderr: string, stdout = '') {
  return async (argv: ReadonlyArray<string>): Promise<RunCommandResult> => {
    const hasSchema = argv[0] === 'audit' && isVarlockDraft(fs.readFileSync(schema, 'utf8'));
    return await Promise.resolve({
      exitCode: 1,
      stdout: Buffer.from(stdout),
      stderr: Buffer.from(hasSchema ? stderr : 'No config items defined'),
    });
  };
}

const UNUSED = `Unused in schema (1):
  - EXAMPLE_ITEM
(Hint: If this is used by an external tool, add # @auditIgnore to the item)
`;

/** The output of `varlock audit` that finds `names`. */
function missing(...names: Array<string>): string {
  return `Missing in schema (${names.length}):\n${names.map((name) => `  - ${name}\n`).join('')}\n${UNUSED}`;
}

describe('namesInCode', () => {
  it('reads the names that `varlock audit` finds, also in colored output', async () => {
    const output = `
\u001B[31m🚨 Schema/code mismatch detected:\u001B[39m

\u001B[31mMissing in schema (5):\u001B[39m
  - \u001B[1mAPP_ONE\u001B[22m\u001B[2m (seen at src/a.js:1:13)\u001B[22m
  - VITE_TWO (seen at src/a.js:1:30)
  - MODE (seen at src/a.js:2:1)
  - DOTENV_PRIVATE_KEY_CI
  - NODE_ENV
(Hint: If a reference is not real, e.g. text inside a string, add # @auditIgnoreKeys(KEY) to the schema header)

${UNUSED}`;
    // Not the keys that Vite puts on `import.meta.env`, and not those of dotenvx.
    expect(await namesInCode(dir, [dir], varlock(output))).toEqual({
      names: ['APP_ONE', 'VITE_TWO', 'NODE_ENV'],
      skipped: [],
    });
    expect(fs.existsSync(schema)).toBe(false);
  });

  it('looks in the directory of the app too when the schema is in another one', async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const run = varlock(UNUSED);
    const envDirectory = path.join(dir, 'env');
    fs.mkdirSync(envDirectory);
    schema = path.join(envDirectory, '.env.schema');
    const found = await namesInCode(
      envDirectory,
      [dir, path.join(dir, 'app'), dir],
      async (argv) => {
        calls.push(argv);
        return await run(argv);
      },
    );
    expect(found).toEqual({ names: [], skipped: [] });
    // varlock skips a directory with a schema or a package.json below a target.
    expect(calls).toEqual([['audit', '.', '..', path.join('..', 'app')]]);
    expect(fs.existsSync(schema)).toBe(false);
  });

  it('looks in the other directories when varlock never looks in one', async () => {
    const vendor = path.join('apps', 'vendor');
    const found = new Map([
      ['.', ['PORT', 'SHARED']],
      [path.join('apps', 'web'), ['SHARED', 'VITE_WEB']],
    ]);
    const calls: Array<ReadonlyArray<string>> = [];
    const run = async (argv: ReadonlyArray<string>) => {
      calls.push(argv);
      const targets = argv.slice(1);
      const names = new Set(targets.flatMap((target) => found.get(target) ?? []));
      return await varlock(
        targets.includes(vendor) ? `Scan target "${vendor}" is never scanned` : missing(...names),
      )(argv);
    };
    const directories = ['apps/web', 'apps/vendor'].map((name) => path.join(dir, name));
    expect(await namesInCode(dir, directories, run)).toEqual({
      names: ['PORT', 'SHARED', 'VITE_WEB'],
      skipped: [path.join(dir, vendor)],
    });
    expect(calls[0]).toEqual(['audit', '.', path.join('apps', 'web'), vendor]);
    expect(fs.existsSync(schema)).toBe(false);
  });

  it('finds no name in code without a variable', async () => {
    expect(await namesInCode(dir, [dir], varlock(UNUSED))).toEqual({ names: [], skipped: [] });
  });

  it('returns nothing when varlock cannot look, and puts the schema back', async () => {
    fs.writeFileSync(schema, '# A draft\r\n');
    expect(
      await namesInCode(dir, [dir], varlock('-- Problems encountered in .env --')),
    ).toBeUndefined();
    expect(fs.readFileSync(schema, 'utf8')).toBe('# A draft\r\n');
  });
});
