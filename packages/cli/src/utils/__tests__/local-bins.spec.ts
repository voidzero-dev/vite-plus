import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { nodeModulesBinPaths, prependLocalBins } from '../local-bins.ts';

let dir: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-local-bins-')));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function bin(...segments: Array<string>): string {
  const binDir = path.join(dir, ...segments, 'node_modules', '.bin');
  fs.mkdirSync(binDir, { recursive: true });
  return binDir;
}

describe('nodeModulesBinPaths', () => {
  it('lists node_modules/.bin from the directory up to the root, nearest first', () => {
    const app = path.join(dir, 'apps', 'web');
    const paths = nodeModulesBinPaths(app);
    expect(paths.slice(0, 3)).toEqual([
      path.join(app, 'node_modules', '.bin'),
      path.join(dir, 'apps', 'node_modules', '.bin'),
      path.join(dir, 'node_modules', '.bin'),
    ]);
    expect(paths.at(-1)).toBe(path.join(path.parse(dir).root, 'node_modules', '.bin'));
  });
});

describe('prependLocalBins', () => {
  it('puts the bin directories that exist first on PATH, nearest first', () => {
    const rootBin = bin();
    const appBin = bin('apps', 'web');
    const system = path.join(dir, 'system-bin');
    const env = prependLocalBins({ PATH: system }, path.join(dir, 'apps', 'web'));
    // `apps/node_modules/.bin` does not exist.
    expect(env.PATH?.split(path.delimiter)).toEqual([appBin, rootBin, system]);
  });

  it.each([
    ['the nearest one', (appBin: string) => [appBin]],
    ['both in the other order', (appBin: string, rootBin: string) => [rootBin, appBin]],
  ])('keeps the order when PATH already has %s', (_name, known) => {
    const rootBin = bin();
    const appBin = bin('apps', 'web');
    const system = path.join(dir, 'system-bin');
    // A package manager script already has such a directory on PATH.
    const start = [system, ...known(appBin, rootBin)].join(path.delimiter);
    const env = prependLocalBins({ PATH: start }, path.join(dir, 'apps', 'web'));
    expect(env.PATH?.split(path.delimiter)).toEqual([appBin, rootBin, system]);
  });

  it('changes the PATH variable that the environment has, whatever its case', () => {
    const rootBin = bin();
    const system = path.join(dir, 'system-bin');
    const env = prependLocalBins({ Path: system }, dir);
    expect(env.Path).toBe([rootBin, system].join(path.delimiter));
    expect(env.PATH).toBeUndefined();
    expect(prependLocalBins({}, dir).PATH).toBe(rootBin);
  });

  it('changes the object that it receives and returns it', () => {
    const rootBin = bin();
    const env: NodeJS.ProcessEnv = { PATH: '' };
    expect(prependLocalBins(env, dir)).toBe(env);
    expect(env.PATH).toBe(rootBin);
  });
});
