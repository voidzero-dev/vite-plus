import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  environmentFiles,
  injectedText,
  isInlined,
  knownPaths,
  loadedEnvironment,
  loadedPaths,
  loadedText,
  loadFailed,
} from '../integration.ts';

const basePath = path.join(os.tmpdir(), 'vp-dotenv-graph');

describe('loadedText', () => {
  it('is the text that varlock writes to `process.env`', () => {
    expect(loadedText({ value: 'a' })).toBe('a');
    expect(loadedText({ value: 3000 })).toBe('3000');
    expect(loadedText({ value: false })).toBe('false');
    expect(loadedText({ value: ['a', 'b'], envStr: 'a,b' })).toBe('a,b');
    expect(loadedText({ value: '' })).toBe('');
    expect(loadedText({})).toBeUndefined();
  });
});

describe('injectedText', () => {
  it('is an empty text without a value only with `@injectUndefinedAsEmpty`', () => {
    expect(injectedText({})).toBeUndefined();
    expect(injectedText({}, { injectUndefinedAsEmpty: false })).toBeUndefined();
    expect(injectedText({}, { injectUndefinedAsEmpty: true })).toBe('');
    expect(injectedText({ value: 3000 }, { injectUndefinedAsEmpty: true })).toBe('3000');
  });
});

describe('isInlined', () => {
  it('is true for an item whose value is not read at run time', () => {
    expect(isInlined({})).toBe(true);
    expect(isInlined({ isSensitive: true })).toBe(false);
    expect(isInlined({ isDynamic: true })).toBe(false);
    // `@sensitive @static`
    expect(isInlined({ isSensitive: true, isDynamic: false })).toBe(true);
  });
});

describe('loadFailed', () => {
  it('is true for errors in the graph and without a graph', () => {
    const state = { varlockLastError: undefined, varlockLoadedEnv: { config: {} } };
    expect(loadFailed(state)).toBe(false);
    expect(loadFailed({ ...state, varlockLastError: 'crashed' })).toBe(true);
    expect(loadFailed({ ...state, varlockLoadedEnv: { config: {}, errors: {} } })).toBe(true);
  });
});

describe('the files of a graph', () => {
  const graph = {
    basePath,
    config: {},
    sources: [
      { enabled: true },
      { path: '.env.staging', enabled: true },
      { path: '../shared/.env.schema', enabled: false },
      { path: '.env.schema' },
    ],
    absentSourcePaths: ['.env', '.env.staging.local'],
  };

  it('are absolute, without the disabled ones', () => {
    expect(loadedPaths(graph)).toEqual([
      path.join(basePath, '.env.staging'),
      path.join(basePath, '.env.schema'),
    ]);
    expect(loadedPaths({ config: {} })).toEqual([]);
  });

  it('are known also when they are disabled or absent', () => {
    const files = [
      '.env.staging',
      '../shared/.env.schema',
      '.env.schema',
      '.env',
      '.env.staging.local',
    ];
    expect(knownPaths(graph)).toEqual(files.map((file) => path.join(basePath, file)));
    expect(knownPaths({ config: {} })).toEqual([]);
  });

  it('tell the environment that varlock looked for', () => {
    expect(loadedEnvironment(graph)).toBe('staging');
    const without = { ...graph, sources: [{ path: '.env.schema' }], absentSourcePaths: ['.env'] };
    expect(loadedEnvironment(without)).toBeUndefined();
    // `.env.local` alone names no environment.
    const local = { ...without, absentSourcePaths: ['.env', '.env.local'] };
    expect(loadedEnvironment(local)).toBeUndefined();
    // The user can switch a file off with `# @disable`.
    const disabled = { path: '.env.staging.local', enabled: false };
    const sources = [{ path: '.env.staging' }, disabled, { path: '.env.schema' }];
    expect(loadedEnvironment({ ...graph, sources, absentSourcePaths: [] })).toBe('staging');
  });
});

describe('environmentFiles', () => {
  it('lists the files of an environment that exist', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-files-'));
    try {
      expect(environmentFiles(directory, 'production')).toEqual([]);
      fs.writeFileSync(path.join(directory, '.env.production.local'), '');
      expect(environmentFiles(directory, 'production')).toEqual(['.env.production.local']);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
