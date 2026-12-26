import { decryptEnvBlobSync, encryptEnvBlobSync } from 'varlock/encrypt-env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LoadedEnvGraph } from '../integration.ts';
import { isParentSecret, isParentValue, recordParentValues } from '../parent-env.ts';
import { resetProcessState } from './fake-integration.ts';

const VARIABLE = '__VARLOCK_PARENT_VALUES';
const KEY = 'a'.repeat(64);

const ROOT: LoadedEnvGraph = {
  config: {
    API: { value: 'root' },
    PORT: { value: 80 },
    TOKEN: { value: 'secret', isSensitive: true },
    SHELL: { value: 'zsh', isSensitive: true },
    UNSET: {},
  },
  overrideKeys: ['SHELL'],
};

beforeEach(() => {
  resetProcessState();
  vi.stubEnv(VARIABLE, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetProcessState();
});

/** Start a process that has `env` from its parent. */
function start(env: NodeJS.ProcessEnv): LoadedEnvGraph | undefined {
  resetProcessState();
  return recordParentValues((name) => env[name], decryptEnvBlobSync);
}

/** The values that count as those of a parent, and the secrets among them. */
function known(values: Record<string, string>): { values: Array<string>; secrets: Array<string> } {
  const names = Object.keys(values);
  return {
    values: names.filter((name) => isParentValue(name, values[name])),
    secrets: names.filter((name) => isParentSecret(name, values[name])),
  };
}

describe('the values of a parent process', () => {
  const values = { API: 'root', PORT: '80', TOKEN: 'secret', SHELL: 'zsh', UNSET: '', OTHER: '' };
  const expected = { values: ['API', 'PORT', 'TOKEN'], secrets: ['TOKEN'] };

  it('are those that it resolved, without the ones of the shell', () => {
    expect(start({ __VARLOCK_ENV: JSON.stringify(ROOT) })).toEqual(ROOT);
    expect(known(values)).toEqual(expected);
    // This process changed them.
    expect(known({ API: 'own', TOKEN: '', toString: 'x' })).toEqual({ values: [], secrets: [] });
    expect(isParentValue('API', undefined)).toBe(false);
  });

  it.each(['_VARLOCK_ENV_KEY', 'VARLOCK_ENV_KEY'])(
    'are known when it encrypted them with `%s`',
    (name) => {
      const blob = encryptEnvBlobSync(JSON.stringify(ROOT), KEY);
      expect(start({ __VARLOCK_ENV: blob, [name]: KEY })).toEqual(ROOT);
      expect(known(values)).toEqual(expected);
    },
  );

  it('have an empty text for an item without a value with `@injectUndefinedAsEmpty`', () => {
    const graph = { ...ROOT, settings: { injectUndefinedAsEmpty: true } };
    start({ __VARLOCK_ENV: JSON.stringify(graph) });
    expect(known(values).values).toEqual([...expected.values, 'UNSET']);
  });

  it('go on to the processes below this one, without their text', () => {
    start({ __VARLOCK_ENV: JSON.stringify(ROOT) });
    // This process starts another one with the env of its own schema.
    const own = { config: { API: { value: 'app' }, NAME: { value: 'app' } }, overrideKeys: [] };
    const env = { __VARLOCK_ENV: JSON.stringify(own), [VARIABLE]: process.env[VARIABLE] };
    expect(env[VARIABLE]).not.toContain('secret');
    start(env);
    // Vitest, for example, sets the API of the first process back for its workers.
    expect(known(values)).toEqual(expected);
    expect(known({ API: 'app', NAME: 'app' })).toEqual({ values: ['API', 'NAME'], secrets: [] });
    // Also when the process between them loaded no env.
    start({ [VARIABLE]: process.env[VARIABLE] });
    expect(known({ NAME: 'app', PORT: '80' }).values).toEqual(['NAME', 'PORT']);
  });

  it.each([
    ['no graph', {}],
    ['no key for the graph', { __VARLOCK_ENV: encryptEnvBlobSync(JSON.stringify(ROOT), KEY) }],
    ['another key', { __VARLOCK_ENV: encryptEnvBlobSync('{}', KEY), _VARLOCK_ENV_KEY: 'b' }],
    ['another text in the variable', { [VARIABLE]: 'of the user' }],
    ['another JSON text in the variable', { [VARIABLE]: '["API","root"]' }],
  ])('are not known with %s', (_, env) => {
    expect(start(env)).toBeUndefined();
    expect(known(values)).toEqual({ values: [], secrets: [] });
    expect(process.env).not.toHaveProperty(VARIABLE);
  });
});
