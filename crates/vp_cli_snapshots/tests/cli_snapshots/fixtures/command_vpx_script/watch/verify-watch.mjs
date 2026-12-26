// Drives a watch mode: change a file the script uses and wait for the restart.
//
//   node verify-watch.mjs <scenario> <vpx args before the entry...>
import { spawn } from 'node:child_process';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const USERS = "export default 'users';\n";
const NO_PORT = "export const port: number = 0;\nthrow new Error('no port yet');\n";

// Long names, so that the files make a glob report above the 64 KB that an IPC pipe takes at once
// on macOS.
async function writeGenerated() {
  await mkdir('generated');
  const names = Array.from({ length: 500 }, (_, i) => `${'long-name-'.repeat(20)}${i}.ts`);
  await Promise.all(names.map((name) => writeFile(`generated/${name}`, 'export {};\n')));
}
const removeGenerated = () => rm('generated', { recursive: true, force: true });

// An index that imports each file as `./file<i>.js`. The last file does not compile.
async function writeModules() {
  await mkdir('generated');
  const names = Array.from({ length: 80 }, (_, i) => `file${i}`);
  const index = names.map((name, i) => `export { value as value${i} } from './${name}.js';\n`);
  await Promise.all([
    writeFile('generated/index.ts', index.join('')),
    ...names.map((name) => writeFile(`generated/${name}.ts`, 'export const value: number = 1;\n')),
  ]);
  await writeFile('generated/file79.ts', 'export const value: number = ;\n');
}

const SCENARIOS = {
  // An imported .ts file changes.
  dependency: {
    cwd: '.',
    first: 'value first',
    file: 'dep.ts',
    edit: "export const value: string = 'second';\n",
    restore: "export const value: string = 'first';\n",
    second: 'value second',
    done: 'restarted after an imported .ts file changed',
  },
  // A .cjs file that an imported CommonJS file re-exports changes. Node.js reads its export names
  // before it loads the file, and then does not report it.
  reexport: {
    cwd: 'reexport',
    first: 'reexport first',
    file: 'impl.cjs',
    edit: "exports.value = 'second';\n",
    restore: "exports.value = 'first';\n",
    second: 'reexport second',
    done: 'restarted after a re-exported .cjs file changed',
  },
  // The tsconfig maps `@lib/*` to another folder.
  tsconfig: {
    cwd: 'paths',
    first: 'name a',
    file: 'tsconfig.json',
    edit: '{ "compilerOptions": { "paths": { "@lib/*": ["./b/*"] } } }\n',
    restore: '{ "compilerOptions": { "paths": { "@lib/*": ["./a/*"] } } }\n',
    second: 'name b',
    done: 'restarted after a tsconfig paths edit',
  },
  // The same with the tsconfig given by `--tsconfig tsconfig.b.json`.
  pinned: {
    cwd: 'paths',
    first: 'name b',
    file: 'tsconfig.b.json',
    edit: '{ "compilerOptions": { "paths": { "@lib/*": ["./a/*"] } } }\n',
    restore: '{ "compilerOptions": { "paths": { "@lib/*": ["./b/*"] } } }\n',
    second: 'name a',
    done: 'restarted after an edit to the tsconfig it was given',
  },
  // The env file changes. The scenarios based on this one pass `--env-file=.env`. The watcher
  // watches the file before the first run, so one edit is enough, and more edits would stop a
  // run that starts slowly.
  env: {
    cwd: 'env',
    first: 'env first',
    change: () => writeFile('.env', 'VALUE=second\n'),
    reset: () => writeFile('.env', 'VALUE=first\n'),
    second: 'env second',
    done: 'restarted after the env file changed',
  },
  // The file that `import('./later.js')` looked for is created.
  created: {
    cwd: 'later',
    first: 'later missing',
    file: 'later.ts',
    edit: "export const value: string = 'found';\n",
    restore: undefined,
    second: 'later found',
    done: 'restarted after the file an import looked for was created',
  },
  // An imported JSON file has a syntax error when the script starts, and is corrected. Node.js
  // parses it after the load hook returned it.
  'broken-json': {
    cwd: 'json',
    setup: () => writeFile('data.json', '{ "value": }\n'),
    first: 'waiting for changes',
    file: 'data.json',
    edit: '{ "value": "second" }\n',
    restore: '{ "value": "first" }\n',
    second: 'data second',
    done: 'restarted after an imported JSON file with a syntax error was corrected',
  },
  // The last of 80 files that a CommonJS package imports as `./file.js` does not compile, and is
  // corrected. The watcher reads the reports only after the script failed.
  'broken-commonjs': {
    cwd: 'commonjs',
    setup: writeModules,
    first: 'waiting for changes',
    file: 'generated/file79.ts',
    edit: 'export const value: number = 1;\n',
    reset: removeGenerated,
    second: 'loaded 80 files',
    done: 'restarted after the last of many files in a CommonJS package was corrected',
  },
  // A file that matches `import.meta.glob('./routes/**/*.ts')` appears.
  'glob-added': {
    cwd: 'glob',
    first: 'routes: health.ts;',
    change: () => writeFile('routes/users.ts', USERS),
    reset: () => rm('routes/users.ts', { force: true }),
    second: 'routes: health.ts users.ts;',
    done: 'restarted after a file that matches a glob was added',
  },
  'glob-removed': {
    cwd: 'glob',
    setup: () => writeFile('routes/users.ts', USERS),
    first: 'routes: health.ts users.ts;',
    change: () => rm('routes/users.ts'),
    reset: () => rm('routes/users.ts', { force: true }),
    second: 'routes: health.ts;',
    done: 'restarted after a file that matches a glob was removed',
  },
  'glob-renamed': {
    cwd: 'glob',
    setup: () => writeFile('routes/users.ts', USERS),
    first: 'routes: health.ts users.ts;',
    change: () => rename('routes/users.ts', 'routes/accounts.ts'),
    reset: () =>
      Promise.all(['users.ts', 'accounts.ts'].map((file) => rm(`routes/${file}`, { force: true }))),
    second: 'routes: accounts.ts health.ts;',
    runs: 2,
    done: 'restarted once after a file that matches a glob was renamed',
  },
  // Neither change counts for the glob. The file that is added last does, so the watcher was
  // watching.
  'glob-unrelated': {
    cwd: 'glob',
    setup: () => writeFile('routes/users.ts', USERS),
    first: 'routes: health.ts users.ts;',
    change: async () => {
      for (let edit = 0; edit < 4; edit += 1) {
        await writeFile('routes/notes.md', `edit ${edit}\n`);
        await writeFile('routes/users.ts', `${USERS}// edit ${edit}\n`);
        await delay(500);
      }
      await writeFile('routes/accounts.ts', USERS);
    },
    reset: () =>
      Promise.all(
        ['users.ts', 'accounts.ts', 'notes.md'].map((file) => rm(`routes/${file}`, { force: true })),
      ),
    second: 'routes: accounts.ts health.ts users.ts;',
    runs: 2,
    done: 'restarted only for the file that matches the glob',
  },
  // macOS can report the new folder and drop the event of the file that follows it. The delay
  // lets the watcher start first, because it finds an earlier file when it starts.
  'glob-new-folder': {
    cwd: 'glob',
    first: 'routes: health.ts;',
    change: async () => {
      await delay(1500);
      await mkdir('routes/admin');
      await delay(10);
      await writeFile('routes/users.ts', USERS);
    },
    reset: () =>
      Promise.all(
        ['admin', 'users.ts'].map((name) => rm(`routes/${name}`, { recursive: true, force: true })),
      ),
    second: 'routes: health.ts users.ts;',
    runs: 2,
    done: 'restarted after a file that matches a glob was added next to a new folder',
  },
  // The first run fails in an import, right after the loader sent a long glob report. Only the
  // report that follows it tells the watcher about the failing file.
  'glob-failed-start': {
    cwd: 'glob',
    entry: './start.ts',
    setup: writeGenerated,
    first: 'no port yet',
    file: 'settings.ts',
    edit: 'export const port: number = 3000;\n',
    reset: () => Promise.all([removeGenerated(), writeFile('settings.ts', NO_PORT)]),
    second: 'routes: 500 on port 3000;',
    done: 'restarted after the file that stopped the first run was fixed',
  },
  // The same, but only the long glob report tells the watcher about the new file. Each run fails.
  'glob-failed-start-added': {
    cwd: 'glob',
    entry: './start.ts',
    setup: writeGenerated,
    first: 'no port yet',
    change: () => writeFile('generated/new.ts', 'export {};\n'),
    reset: removeGenerated,
    second: 'change in ./generated/new.ts',
    done: 'saw a new file that matches a glob after the first run failed',
  },
};
// `pinned` with a separate config file path before `--tsconfig`, and an env file whose
// TS_NODE_PROJECT names `tsconfig.json`. The scenario passes them: on this script's command
// line, Node.js would read the config file and the env file for this script too.
SCENARIOS['pinned-config'] = {
  ...SCENARIOS.pinned,
  args: [
    '--experimental-config-file',
    'custom.json',
    '--tsconfig',
    'tsconfig.b.json',
    '--env-file=.env.tsconfig',
  ],
};

// A Node.js option with a separate value before `--watch` and `--env-file`. The scenarios pass
// them for the same reason as `pinned-config`. oxc-node's watcher does not list `--test-timeout`,
// and Node.js 22 has no `--process-timeout`.
SCENARIOS['env-test-timeout'] = {
  ...SCENARIOS.env,
  args: ['--test-timeout', '60000', '--watch', '--env-file=.env'],
};
SCENARIOS['env-process-timeout'] = {
  ...SCENARIOS.env,
  args: ['--process-timeout', '60s', '--watch', '--env-file=.env'],
};

// The same file, which `require('./later.js')` looked for.
SCENARIOS['created-required'] = {
  ...SCENARIOS.created,
  entry: './require.cts',
  done: 'restarted after the file a require() looked for was created',
};

// The .ts file does not compile when the script starts, and is corrected.
SCENARIOS['broken-ts'] = {
  ...SCENARIOS.dependency,
  setup: () => writeFile('dep.ts', 'export const value: string = ;\n'),
  first: 'waiting for changes',
  done: 'restarted after an imported .ts file that did not compile was corrected',
};

// A worker thread imports the .ts file, which is valid or does not compile at first.
SCENARIOS.worker = {
  ...SCENARIOS.dependency,
  entry: './worker.ts',
  first: 'worker first',
  second: 'worker second',
  done: 'restarted after a file that a worker imports changed',
};
SCENARIOS['broken-worker'] = {
  ...SCENARIOS['broken-ts'],
  entry: './worker.ts',
  second: 'worker second',
  done: 'restarted after a file that a worker imports and that did not compile was corrected',
};

// A `require()`d ES module imports the .ts file that does not compile.
SCENARIOS['broken-required'] = {
  ...SCENARIOS['broken-ts'],
  entry: './required.cts',
  second: 'required second',
  done: 'restarted after a file that a required ES module imports and that did not compile was corrected',
};

// The same change, for a glob in a file that a worker thread loads with require().
SCENARIOS['glob-required'] = {
  ...SCENARIOS['glob-added'],
  entry: './worker.ts',
  done: 'restarted for a glob in a file that a worker requires',
};

const [name, ...vpxArgs] = process.argv.slice(2);
const scenario = SCENARIOS[name];
process.chdir(scenario.cwd);
await scenario.setup?.();

const child = spawn('vpx', [...vpxArgs, ...(scenario.args ?? []), scenario.entry ?? './main.ts'], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
const waiters = [];
const onData = (data) => {
  logs += data;
  for (const waiter of waiters) {
    waiter();
  }
};
child.stdout.on('data', onData);
child.stderr.on('data', onData);

function waitFor(text) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${text}`)), 20000);
    const check = () => {
      if (logs.includes(text)) {
        clearTimeout(timer);
        resolve();
      }
    };
    waiters.push(check);
    check();
  });
}

try {
  await waitFor(scenario.first);
  // The watcher watches a file only once the child reports it, which can be after its
  // first output, and macOS drops a change made before the watcher is ready. Keep
  // rewriting the file until the restart shows up.
  // A glob needs no second try: the report lists its files, so the watcher sees a change
  // made before it watched.
  const restarted = waitFor(scenario.second);
  if (scenario.change) {
    await scenario.change();
    await restarted;
  } else {
    const rewrite = () => writeFile(scenario.file, scenario.edit);
    await rewrite();
    const timer = setInterval(() => rewrite().catch(() => {}), 500);
    try {
      await restarted;
    } finally {
      clearInterval(timer);
    }
  }
  if (scenario.runs !== undefined) {
    // Give the last run time to cause a restart that it must not cause.
    await delay(1000);
    const runs = logs.split('routes: ').length - 1;
    if (runs !== scenario.runs) {
      throw new Error(`expected ${scenario.runs} runs, got ${runs}`);
    }
  }
  console.log(`vpx ${[...vpxArgs, ...(scenario.args ?? [])].join(' ')} ${scenario.done}`);
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  if (scenario.reset) {
    await scenario.reset();
  } else {
    await (scenario.restore === undefined
      ? rm(scenario.file, { force: true })
      : writeFile(scenario.file, scenario.restore));
  }
  child.kill();
  // A stopped watcher ends only after it continues. A script that crashed did not continue it.
  child.kill('SIGCONT');
}
