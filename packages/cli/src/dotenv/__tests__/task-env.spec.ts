import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LoadedEnvGraph } from '../integration.ts';
import { resetProcessState } from './fake-integration.ts';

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
  resetProcessState();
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

/** The variables of a workflow run in GitHub Actions that varlock reads. */
const GITHUB_ACTIONS = {
  CI: 'true',
  GITHUB_ACTIONS: 'true',
  GITHUB_ACTOR: 'octocat',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REF_NAME: 'main',
  GITHUB_REPOSITORY: 'acme/app',
  GITHUB_RUN_ID: '42',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567',
  GITHUB_WORKFLOW: 'Deploy',
};

/** The variables of `GITHUB_ACTIONS` that are the same in each run for a branch. */
const GITHUB_BRANCH = [
  'CI',
  'GITHUB_ACTIONS',
  'GITHUB_REF',
  'GITHUB_REF_NAME',
  'GITHUB_REPOSITORY',
  'GITHUB_SERVER_URL',
];

/** Write `files` to the project, and return the graph of a load that read them. */
function graphOf(
  files: Record<string, string>,
  config: LoadedEnvGraph['config'] = {},
): LoadedEnvGraph {
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), text);
  }
  const sources = Object.keys(files).map((name) => ({ path: name }));
  return { basePath: root, sources, config };
}

describe('variablesHiddenFrom', () => {
  it('lists the variables of the items that the load did not get', () => {
    runner.env = { TOKEN: 'shell', KNOWN: 'shell', OTHER: 'x' };
    const graph = { config: { TOKEN: {}, KNOWN: {}, MISSING: {} }, overrideKeys: ['KNOWN'] };
    expect(task.variablesHiddenFrom(graph, { KNOWN: 'shell' })).toEqual({ TOKEN: 'shell' });
  });

  it('lists no value that a parent process resolved for a schema of its own', async () => {
    vi.stubEnv('__VARLOCK_PARENT_VALUES', undefined);
    const { recordParentValues } = await import('../parent-env.ts');
    const parent = JSON.stringify({
      config: { API: { value: 'root' }, PORT: { value: '80' } },
      overrideKeys: ['PORT'],
    });
    recordParentValues(
      (name) => (name === '__VARLOCK_ENV' ? parent : undefined),
      () => '',
    );
    runner.env = { API: 'root', PORT: '80' };
    expect(task.variablesHiddenFrom({ config: { API: {}, PORT: {} } }, {})).toEqual({ PORT: '80' });
  });

  it('lists an item that the graph leaves out, such as an `@internal` one', () => {
    runner.env = { VAULT_TOKEN: 'shell', KNOWN_TOKEN: 'shell' };
    const graph = graphOf({
      '.env.shared': '# @internal\nVAULT_TOKEN=\n# @internal\nKNOWN_TOKEN=\n',
    });
    const hidden = task.variablesHiddenFrom(graph, { KNOWN_TOKEN: 'task' });
    expect(hidden).toEqual({ VAULT_TOKEN: 'shell' });
  });

  it('lists the variables of the CI platform for a built-in variable of varlock', () => {
    runner.env = GITHUB_ACTIONS;
    const { CI, ...hidden } = GITHUB_ACTIONS;
    // The runner gives `CI` to every task.
    expect(task.variablesHiddenFrom({ config: { VARLOCK_ENV: {} } }, { CI })).toEqual(hidden);
    expect(task.variablesHiddenFrom({ config: { VARLOCK_OS: {}, API: {} } }, { CI })).toEqual({});
  });

  it('finds a built-in variable that `varlock.filter` leaves out of the graph', () => {
    runner.env = GITHUB_ACTIONS;
    const { CI, ...hidden } = GITHUB_ACTIONS;
    const schema = 'VITE_API=if(eq($VARLOCK_ENV, production), live, test)\n';
    const graph = graphOf({ '.env.schema': schema }, { VITE_API: {} });
    expect(task.variablesHiddenFrom(graph, { CI })).toEqual(hidden);
  });

  it('lists nothing that the load had', () => {
    runner.env = { TOKEN: 'shell' };
    const graph = { config: { TOKEN: {} } };
    expect(task.variablesHiddenFrom(graph, { TOKEN: 'shell' })).toEqual({});
    expect(task.variablesHiddenFrom(graph, { TOKEN: 'task' })).toEqual({ TOKEN: 'shell' });
  });

  it('lists no variable that the load must not get', () => {
    runner.env = { TOKEN: 'shell' };
    const graph = { config: { TOKEN: {} } };
    expect(task.variablesHiddenFrom(graph, { TOKEN: undefined })).toEqual({});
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

  it('tracks a variable that Vite+ added to the process, also with another copy', async () => {
    reserve('VP_TEST_ADDED');
    fs.writeFileSync(path.join(root, '.env.schema'), 'VP_TEST_ADDED=\n');
    runner.env = { VP_TEST_ADDED: 'shell' };
    task.addHiddenVariables(root);
    vi.resetModules();
    task = await importModule();
    task.trackVariables(
      { config: { VP_TEST_ADDED: { value: 'shell' } } },
      { secrets: false, userEnv: { VP_TEST_ADDED: 'shell' } },
    );
    expect(runner.tracked).toEqual(['VP_TEST_ADDED']);
  });

  it('tracks each variable that selects the env files, also without `@public`', () => {
    const selecting = graphOf(
      {
        '.env.schema': [
          '# @currentEnv=$APP_ENV',
          '# ---',
          'APP_ENV=fallback($DEPLOY_ENV, development)',
          'TOKEN=$DEPLOY_ENV',
        ].join('\n'),
        '.env.shared': 'DEPLOY_ENV=${STAGE}\nSTAGE=ref("APP_ENV")\n',
      },
      { APP_ENV: { isSensitive: true }, TOKEN: { isSensitive: true } },
    );
    task.trackVariables(selecting, { secrets: false, userEnv: { STAGE: 'b' } });
    // The config of the task decides about a variable that it names.
    expect(runner.tracked).toEqual(['APP_ENV', 'DEPLOY_ENV']);
  });

  it('tracks the CI platform without the data of one run', () => {
    runner.env = GITHUB_ACTIONS;
    const { CI } = GITHUB_ACTIONS;
    const track = (...items: Array<string>) => {
      runner.tracked = [];
      const config = Object.fromEntries(items.map((name) => [name, { value: 'a' }]));
      task.trackVariables({ config }, { secrets: false, userEnv: { CI } });
      return runner.tracked.filter((name) => Object.hasOwn(GITHUB_ACTIONS, name)).toSorted();
    };
    expect(track('API')).toEqual([]);
    expect(track('VARLOCK_ENV')).toEqual(GITHUB_BRANCH);
    expect(track('VARLOCK_ENV', 'VARLOCK_COMMIT_SHA_SHORT')).toEqual([
      ...GITHUB_BRANCH,
      'GITHUB_SHA',
    ]);
    expect(track('VARLOCK_BUILD_URL')).toEqual([...GITHUB_BRANCH, 'GITHUB_RUN_ID'].toSorted());
    // Another branch gives another value, also when it has the name of the user.
    runner.env = { ...GITHUB_ACTIONS, GITHUB_REF_NAME: 'octocat' };
    expect(track('VARLOCK_ENV')).toContain('GITHUB_REF_NAME');
  });

  it('tracks a built-in variable that only the files name, but no key', () => {
    runner.env = GITHUB_ACTIONS;
    const schema = '# The key is in VARLOCK_ENV_KEY.\n\nVITE_API=http://$VARLOCK_ENV\n';
    const filtered = graphOf({ '.env.schema': schema }, { VITE_API: { value: 'a' } });
    task.trackVariables(filtered, { secrets: false, userEnv: {} });
    expect(runner.tracked).toEqual(expect.arrayContaining(['VARLOCK_ENV', ...GITHUB_BRANCH]));
    expect(runner.tracked).not.toContain('VARLOCK_ENV_KEY');
  });

  it('does not track the number of a Jenkins build', () => {
    const config = { VARLOCK_ENV: { value: 'preview' } };
    runner.env = { JENKINS_URL: 'https://ci.example.com/', BUILD_ID: '42' };
    task.trackVariables({ config }, { secrets: false, userEnv: {} });
    expect(runner.tracked).toEqual(expect.arrayContaining(['JENKINS_URL', 'CHANGE_ID']));
    expect(runner.tracked).not.toContain('BUILD_ID');
    // It can be the only sign of another platform.
    runner.env = { BUILD_ID: '42' };
    task.trackVariables({ config }, { secrets: false, userEnv: {} });
    expect(runner.tracked).toContain('BUILD_ID');
  });

  it('tracks a CI marker that the shell does not have', () => {
    const config = { VARLOCK_ENV: { value: 'development' } };
    runner.env = { NODE: '/usr/bin/node' };
    task.trackVariables({ config }, { secrets: false, userEnv: {} });
    expect(runner.tracked).toEqual(expect.arrayContaining(['CI', 'GITHUB_ACTIONS', 'VERCEL']));
    // npm sets `NODE` for a script.
    expect(runner.tracked).not.toContain('NODE');
  });
});
