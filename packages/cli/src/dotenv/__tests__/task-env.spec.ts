import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The variables of the shell, which a cached task does not have.
const runner = vi.hoisted(() => ({
  env: {} as Record<string, string>,
  notUtf8: [] as Array<string>,
  tracked: [] as Array<string>,
  read(name: string) {
    if (runner.notUtf8.includes(name)) {
      throw new Error(`${name} is not UTF-8`);
    }
    return runner.env[name];
  },
}));

vi.mock('@voidzero-dev/vite-task-client', () => ({
  getEnv(name: string, options?: { tracked?: boolean }) {
    if (options?.tracked !== false) {
      runner.tracked.push(name);
    }
    return runner.read(name);
  },
  getEnvs: () => {
    const names = Object.keys(runner.env).filter((name) => name.includes('VARLOCK_'));
    return Object.fromEntries(names.map((name) => [name, runner.read(name)]));
  },
}));

const importModule = async () => import('../task-env.ts');

let root: string;
let task: Awaited<ReturnType<typeof importModule>>;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-task-'));
  // The module keeps the variables that it added to the process.
  vi.resetModules();
  task = await importModule();
});

afterEach(() => {
  vi.unstubAllEnvs();
  Object.assign(runner, { env: {}, notUtf8: [], tracked: [] });
  fs.rmSync(root, { recursive: true, force: true });
});

/** Let the test remove a variable that the module sets. */
function reserve(...names: Array<string>): void {
  for (const name of names) {
    vi.stubEnv(name, undefined);
  }
}

describe('addHiddenVariables', () => {
  it('adds the variables of the schema and of varlock, without a digest in the cache', () => {
    reserve('VP_TEST_HIDDEN', 'VP_TEST_UNSET', '_VARLOCK_TEST');
    vi.stubEnv('VP_TEST_SET', 'task');
    const schema = '# ---\nVP_TEST_HIDDEN=\nVP_TEST_SET=\nVP_TEST_UNSET=default\n';
    fs.writeFileSync(path.join(root, '.env.schema'), schema);
    runner.env = { VP_TEST_HIDDEN: 'a', VP_TEST_SET: 'b', VP_TEST_OTHER: 'c', _VARLOCK_TEST: 'd' };
    task.addHiddenVariables(root);
    expect(process.env).toMatchObject({ VP_TEST_HIDDEN: 'a', _VARLOCK_TEST: 'd' });
    expect(process.env.VP_TEST_SET).toBe('task');
    expect(process.env.VP_TEST_OTHER).toBeUndefined();
    expect(process.env.VP_TEST_UNSET).toBeUndefined();
    expect(runner.tracked).toEqual([]);
  });

  it('ignores a schema that does not exist, and a value that is not UTF-8', () => {
    task.addHiddenVariables(root);
    reserve('VP_TEST_BYTES');
    fs.writeFileSync(path.join(root, '.env.schema'), 'VP_TEST_BYTES=\n');
    runner.notUtf8 = ['VP_TEST_BYTES'];
    task.addHiddenVariables(root);
    expect(process.env.VP_TEST_BYTES).toBeUndefined();
  });
});

describe('variablesHiddenFrom', () => {
  it('lists the declared variables that the load did not get', () => {
    runner.env = { TOKEN: 'shell', KNOWN: 'shell', OTHER: 'x' };
    const graph = { config: { TOKEN: {}, KNOWN: {}, MISSING: {} }, overrideKeys: ['KNOWN'] };
    expect(task.variablesHiddenFrom(graph)).toEqual({ TOKEN: 'shell' });
    expect(task.variablesHiddenFrom({})).toEqual({});
  });
});

describe('trackVariables', () => {
  const graph = {
    config: {
      PUBLIC: { value: 'a' },
      FROM_TASK: { value: 'b' },
      SECRET: { value: 'c', isSensitive: true },
      INLINED_SECRET: { value: 'd', isSensitive: true, isDynamic: false },
    },
  };
  const userEnv = { FROM_TASK: 'b' };

  it('tracks what the output can have, and leaves the variables of the task alone', () => {
    task.trackVariables(graph, { secrets: false, userEnv });
    expect(runner.tracked).toEqual(['PUBLIC', 'INLINED_SECRET']);
  });

  it('tracks the secrets and the key of an output that has them', () => {
    task.trackVariables(graph, { secrets: true, userEnv });
    expect(runner.tracked).toEqual([
      'PUBLIC',
      'SECRET',
      'INLINED_SECRET',
      '_VARLOCK_ENV_KEY',
      'VARLOCK_ENV_KEY',
    ]);
  });

  it('tracks a variable that Vite+ added to the process', () => {
    reserve('VP_TEST_ADDED');
    fs.writeFileSync(path.join(root, '.env.schema'), 'VP_TEST_ADDED=\n');
    runner.env = { VP_TEST_ADDED: 'shell' };
    task.addHiddenVariables(root);
    task.trackVariables(
      { config: { VP_TEST_ADDED: { value: 'shell' } } },
      { secrets: false, userEnv: { VP_TEST_ADDED: 'shell' } },
    );
    expect(runner.tracked).toEqual(['VP_TEST_ADDED']);
  });
});
