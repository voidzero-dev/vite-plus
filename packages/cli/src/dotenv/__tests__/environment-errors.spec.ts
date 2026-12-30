import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { environmentErrors } from '../environment-errors.ts';
import type { LoadedEnvGraph } from '../integration.ts';

const INVALID = 'ref(): invalid dependency: word';
const DERIVED = 'Dependency HOST is invalid';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-errors-'));
  fs.mkdirSync(path.join(dir, 'shared'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Write `files`, by name, and return the names. */
function write(files: Record<string, string>): Array<string> {
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  return Object.keys(files);
}

/** A load of `files` with the errors `configItems` and `root`. */
function failedLoad(
  files: ReadonlyArray<string>,
  configItems: Record<string, string>,
  ...root: Array<string>
): LoadedEnvGraph {
  const sources = files.map((file) => ({ path: file }));
  return { basePath: dir, config: {}, sources, errors: { configItems, root } };
}

/** The items with an error of production, when each load has the errors `items`. */
function itemsOf(
  own: Record<string, string>,
  common: Record<string, string>,
  items: Record<string, string>,
): Array<string> {
  const commonFiles = write(common);
  const production = failedLoad([...write(own), ...commonFiles], items);
  const { errors } = environmentErrors(production, failedLoad(commonFiles, items)) ?? {};
  return Object.keys(errors?.configItems ?? {});
}

describe('environmentErrors', () => {
  it('leaves out the errors that each environment has', () => {
    const files = write({ '.env': 'A=pa$word\n', '.env.schema': 'A=\nB=\n' });
    const own = write({ '.env.production': 'B=x$word\n' });
    const common = failedLoad(files, { A: INVALID }, '.env: a');
    const errorsOf = (production: LoadedEnvGraph) => environmentErrors(production, common)?.errors;
    expect(errorsOf(failedLoad([...own, ...files], { A: INVALID }, '.env: a'))).toBe(undefined);
    expect(errorsOf(failedLoad([...own, ...files], { A: INVALID, B: 'b' }, '.env: a'))).toEqual({
      configItems: { B: 'b' },
      root: [],
    });
    expect(errorsOf(failedLoad([...own, ...files], { A: 'b' }, '.env: a', 'p: b'))).toEqual({
      configItems: { A: 'b' },
      root: ['p: b'],
    });
  });

  it('keeps the error of an item that a file of the environment sets too', () => {
    const common = { '.env': 'A=pa$word\n', '.env.schema': 'A=\n' };
    expect(itemsOf({ '.env.production': 'A=pa$word\n' }, common, { A: INVALID })).toEqual(['A']);
    // varlock takes no value from `A=`, so the one of `.env` counts.
    expect(itemsOf({ '.env.production': 'A=\n' }, common, { A: INVALID })).toEqual([]);
    // With `@currentEnv`, varlock does not load the file.
    expect(itemsOf({}, common, { A: INVALID })).toEqual([]);
  });

  it('keeps the error of an item whose value a file of the environment changes', () => {
    const items = { PORT: 'not a number' };
    const own = { '.env.production': 'BASE=xyz\n' };
    expect(itemsOf(own, { '.env': 'PORT=$BASE\nBASE=abc\n' }, items)).toEqual(['PORT']);
    // Through another variable, and from a default of the schema.
    const schema = { '.env.schema': 'PORT="${NAME}"\nNAME=\n', '.env': 'NAME=$BASE\nBASE=abc\n' };
    expect(itemsOf(own, schema, items)).toEqual(['PORT']);
    expect(itemsOf(own, { '.env.schema': '', '.env': 'PORT=$A\nA=$PORT\n' }, items)).toEqual([]);
    // The value of `.env` wins over the default.
    const value = { '.env': 'PORT=abc\nBASE=1\n', '.env.schema': 'PORT=$BASE\nBASE=\n' };
    expect(itemsOf(own, value, items)).toEqual([]);
  });

  it('leaves out an error in the text of `.env`, also when the text refers to another item', () => {
    const own = { '.env.production': 'HOST=b\n' };
    const common = { '.env': 'URL=http://pa$word@$HOST\nHOST=a\n' };
    expect(itemsOf(own, common, { URL: INVALID })).toEqual([]);
    const call = { '.env': 'URL=fn($HOST)\nHOST=a\n' };
    expect(itemsOf(own, call, { URL: 'Unknown resolver function: fn()' })).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('keeps an error that a named pipe can have too', () => {
    const files = write({ '.env': 'A=pa$word\n' });
    // 1Password makes one, and a read of it does not end here.
    execFileSync('mkfifo', [path.join(dir, '.env.production')]);
    const production = failedLoad(['.env.production', ...files], { A: INVALID });
    const { errors } = environmentErrors(production, failedLoad(files, { A: INVALID })) ?? {};
    expect(errors?.configItems).toEqual({ A: INVALID });
  });

  it('leaves out the error that comes from another item', () => {
    const items = { URL: DERIVED, HOST: INVALID };
    const common = { '.env': 'URL=http://$HOST:$PORT\nHOST=pa$word\nPORT=1\n' };
    expect(itemsOf({ '.env.production': 'PORT=2\n' }, common, items)).toEqual([]);
    expect(itemsOf({ '.env.production': 'HOST=x$word\n' }, common, items)).toEqual(['HOST']);
    // Only production has this item, and the mistake is in `.env`.
    const files = write({ '.env': 'HOST=pa$word\n' });
    const production = failedLoad(
      [...write({ '.env.production': 'URL=$HOST\n' }), ...files],
      items,
    );
    const { errors } = environmentErrors(production, failedLoad(files, { HOST: INVALID })) ?? {};
    expect(errors).toBe(undefined);
  });

  it('reads the files of an import', () => {
    const common = { 'shared/.env': 'A=pa$word\n', '.env': '# @import(./shared/)\n# ---\n' };
    const own = { '.env.production': 'B=2\n', 'shared/.env.production': 'A=x$word\n' };
    expect(itemsOf(own, common, { A: INVALID })).toEqual(['A']);
  });

  it('keeps a load without a result, and one when the other has no errors', () => {
    const files = write({ '.env': 'A=pa$word\n' });
    const failed = failedLoad(files, { A: INVALID });
    const valid = { config: {} };
    expect(environmentErrors(undefined, failed)).toBe(undefined);
    expect(environmentErrors(valid, failed)).toBe(valid);
    expect(environmentErrors(failed, valid)).toBe(failed);
  });
});
