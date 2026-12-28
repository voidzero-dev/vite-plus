// `vp test`: one schema for all projects of a run, and `ENV` in each test file.

import path from 'node:path';

import type { Plugin, ResolvedConfig } from 'vite';
import { normalizePath } from 'vite';
import type { TestProject, Vitest } from 'vitest/node';

import { hookError } from '../utils/error.ts';
import { displayRelative, pkgRoot } from '../utils/path.ts';
import {
  environmentOf,
  textsOfFiles,
  unresolvedCopies,
  withoutCopies,
  withoutOtherLoads,
} from './copied-env.ts';
import { handlerOf } from './integration-hooks.ts';
import type { LoadedEnvGraph, VarlockPluginOptions } from './integration.ts';
import {
  BUILD_PHASE,
  isInlined,
  loadedText,
  loadFailed,
  STATE_VARIABLE,
  TEST_ENV_MARK,
} from './integration.ts';
import {
  keepInheritedEnv,
  keepLoadedEnv,
  loadSchema,
  loadSetupVariables,
  requestVariables,
  returnToTests,
} from './load-schema.ts';
import { ownEnvOf } from './own-env.ts';
import { isParentSecret } from './parent-env.ts';
import type { TestProjects } from './process-schema.ts';
import {
  includesSchema,
  loadedSchemaRoot,
  rootConfig,
  startEnvironment,
  usedSchemas,
} from './process-schema.ts';
import { processState } from './process-state.ts';
import { ensureTestEnv, recordTestEnv, runWithTestEnv } from './test-env-setup.ts';
import type { TestEnv } from './test-env-sources.ts';
import { inheritTestEnv, testEnvOf } from './test-env-sources.ts';
import type { VarlockModules } from './varlock-modules.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';
import { isServer } from './vite5.ts';
import { warnOnce } from './warn-once.ts';

/**
 * The schema to load for a test project that has the one of `root`. Vitest
 * resolves the projects in parallel, so this is a guess, for the plugins that
 * read `process.env` in their `config` hooks: `loadForProjects` decides.
 */
export function schemaForProject(root: string): string {
  const loaded = loadedSchemaRoot();
  return loaded === undefined || (includesSchema(root, loaded) && !includesSchema(loaded, root))
    ? root
    : loaded;
}

/** The schema that has all of `roots`: the one of the root config, or else one of them. */
function commonSchema(roots: ReadonlyArray<string>): string | undefined {
  const config = rootConfig();
  const ofRootConfig = config?.isSchemaOff ? undefined : config?.schemaRoot;
  return [ofRootConfig, ...roots].find(
    (candidate) =>
      candidate !== undefined && roots.every((root) => includesSchema(candidate, root)),
  );
}

function schemaConflict(roots: ReadonlyArray<string>): Error {
  const directory = process.cwd();
  const files = roots.map((root) =>
    displayRelative(path.join(root, DOTENV_SCHEMA_FILE), directory),
  );
  const example = displayRelative(roots.find((root) => root !== directory) ?? '', directory);
  return hookError(
    [
      `The projects of this test run have different schemas: ${files.join(', ')}. One vp process loads one schema, so some tests would get the values of another project. Choose one of these:`,
      `  - Import the directory of each schema in the ${DOTENV_SCHEMA_FILE} of the workspace root, without \`pick\`: \`@import(./${example}/)\`.`,
      '  - Test each package with its own schema: `vp run -r test`.',
      '  - Select a project: `vp test --project <name>`.',
      '  - If the tests need no env, set `dotenv: { schema: false }` in the root config.',
    ].join('\n'),
  );
}

/**
 * The names of the items that would not have the same value with each of
 * `environments`. An item that one does not set has the value of the shell, or the
 * one of `files`.
 */
function differentItems(
  { integration, userEnv }: VarlockModules,
  environments: ReadonlyArray<NodeJS.ProcessEnv>,
  files: ReturnType<typeof textsOfFiles>,
): Array<string> {
  const shell = userEnv();
  return Object.keys(integration.varlockLoadedEnv?.config ?? {}).filter((name) => {
    const values = environments.map(
      (testEnv) => (name in testEnv ? testEnv : shell)[name] ?? files.get(name)?.text,
    );
    return new Set(values).size > 1;
  });
}

/**
 * Whether a project has the variable `name` only because `process.env` had it, as in
 * `{ ...process.env }`, with the text that `root` sets.
 */
function isCopyOf(root: TestEnv, { variables, sources }: TestEnv, name: string): boolean {
  const source = sources.get(name);
  return (
    source?.isResult === false &&
    source.namesInProcess.has(name) &&
    !(name in startEnvironment()) &&
    variables[name] === root.variables[name]
  );
}

/**
 * Load the schema of `projects` for their tests, with the variables that they
 * set in `test.env`. Vitest gives those of the root config to all projects.
 */
function loadForTests(
  varlock: VarlockModules,
  schemaRoot: string,
  mode: string,
  projects: TestProjects,
): void {
  const load = () => {
    const [ofRoot, ...ofProjects] = [projects[0].vitest, ...projects].map(({ config }) => {
      const testEnv = testEnvOf(config);
      return { testEnv, own: withoutCopies(testEnv, schemaRoot, mode, varlock.userEnv()) };
    });
    const environments = ofProjects.map(({ testEnv, own }) => {
      const environment = { ...ofRoot.own };
      for (const name of Object.keys(testEnv.variables)) {
        if (!isCopyOf(ofRoot.testEnv, testEnv, name)) {
          delete environment[name];
        }
      }
      return Object.assign(environment, own);
    });
    const testEnv: NodeJS.ProcessEnv = {};
    for (const environment of environments.toReversed()) {
      Object.assign(testEnv, environment);
    }
    loadSchema(varlock, schemaRoot, { mode, testEnv });
    return environments;
  };
  const expected = environmentOf(schemaRoot, mode);
  let environments = load();
  const environment = environmentOf(schemaRoot, mode);
  if (environment !== expected) {
    // `@currentEnv` selected other files.
    environments = load();
  }
  if (environments.length === 1) {
    return;
  }
  const files = textsOfFiles(schemaRoot, environment ?? mode);
  const names = differentItems(varlock, environments, files);
  if (names.length > 0) {
    warnOnce(
      projects[0].vite.config,
      `Not all test projects have the same ${names.join(', ')} in \`test.env\`. A test run has one env, so each test gets the value of the first project that sets it. To test a project with its own values, run it alone: \`vp test --project <name>\`.`,
    );
  }
}

/** What decides about the variables in the `test.env` of a config. */
interface FinalEnv {
  /** The resolved config, whose env files the config can have read itself. */
  viteConfig: ResolvedConfig;
  /** The own env of the root config, for the variables of its `test.env`, which the projects get. */
  ofRoot?: Readonly<NodeJS.ProcessEnv>;
  /** The env of the run, for a config that uses its schema. */
  graph?: LoadedEnvGraph | undefined;
  /** The `define` of a browser project. */
  define?: ResolvedConfig['define'];
}

/**
 * Take the env of another load out of the `test.env` of `config`, after the final load.
 * Vitest writes these variables over those of the process in each worker. A copy of
 * `process.env` has the graph of an earlier load, and `ENV` would get its values. When the
 * option is `process.env` itself, it has the env of the tests.
 *
 * varlock decides about each item of `graph`. Another variable stays when the env files of
 * the config or the shell have the same text: two packages can have the same line.
 *
 * The browser plugin of Vitest adds an entry to `define` for each variable, before the run
 * starts. These entries get the same values. A secret gets no entry, because Vite writes
 * them all into the client code.
 */
function removeOtherLoads(
  config: Pick<Vitest['config'], 'env'>,
  { viteConfig, ofRoot = {}, graph, define }: FinalEnv,
): void {
  // A config in JavaScript can have `false` here.
  if (!config.env || config.env === process.env) {
    return;
  }
  const testEnv = testEnvOf(config);
  const { variables } = testEnv;
  const items = graph?.config ?? {};
  const own = ownEnvOf(viteConfig);
  const isItem = (name: string) => Object.hasOwn(items, name);
  const isOwn = (name: string) => [own, ofRoot].some((env) => env[name] === variables[name]);
  const env = withoutOtherLoads(testEnv, {
    schemaRoot: graph && loadedSchemaRoot(),
    canBeCopy: (name) => isItem(name) || !isOwn(name),
  });
  for (const [name, { namesInFiles }] of testEnv.sources) {
    if (!isItem(name) || !namesInFiles.has(name)) {
      continue;
    }
    delete env[name];
    const text = loadedText(items[name]);
    if (graph?.settings?.disableProcessEnvInjection === true && text !== undefined) {
      // varlock writes nothing in a worker, which starts with the variables of this process.
      process.env[name] ??= text;
    }
  }
  // As in `import.meta.env` of an app, a browser gets no secret of a parent process.
  const isParentSecretOfClient = (name: string, text: string | undefined) =>
    define !== undefined && !isItem(name) && isParentSecret(name, text);
  for (const [name, text] of Object.entries(env)) {
    if (isParentSecretOfClient(name, text)) {
      delete env[name];
    }
  }
  // Vite's `loadEnv` prefers the values of the other load in `process.env` to the env files.
  const isResult = Object.keys(own).every((name) => name in variables);
  for (const name of Object.keys(variables).filter((key) => !Object.hasOwn(env, key))) {
    let text: string | undefined;
    if (isItem(name)) {
      text = items[name].isSensitive ? undefined : loadedText(items[name]);
    } else if (
      isResult &&
      own[name] !== undefined &&
      !STATE_VARIABLE.test(name) &&
      !isParentSecretOfClient(name, own[name])
    ) {
      text = own[name];
      env[name] = text;
    }
    const key = `import.meta.env.${name}`;
    if (define?.[key] !== JSON.stringify(variables[name])) {
      continue;
    }
    if (text === undefined) {
      delete define[key];
    } else {
      define[key] = JSON.stringify(text);
    }
  }
  config.env = env;
}

/**
 * Do this for each config of a run. `users` are the projects whose tests get the env in
 * `graph`. Nothing else decides about the variables of the other ones, which have no schema.
 * In a run without `users`, a project that does not run can have loaded a schema before.
 */
export function finishTestEnv(
  { config, projects, vite }: Pick<Vitest, 'config' | 'projects' | 'vite'>,
  users: TestProjects = [],
  graph?: LoadedEnvGraph,
): void {
  // The env files there can also have a variable that only a project copied from another load.
  const { env: rootEnv } = config;
  const ofRoot = rootEnv
    ? Object.fromEntries(Object.entries(ownEnvOf(vite.config)).filter(([name]) => name in rootEnv))
    : undefined;
  for (const project of projects) {
    const isUser = users.includes(project);
    const isBrowser = project.isBrowserEnabled();
    if (!isUser && !isBrowser && project.config !== config) {
      // The workers get those of the root config too, which can lose some of them below. A
      // browser gets only those of the project.
      inheritTestEnv(project.config, config);
    }
    removeOtherLoads(project.config, {
      viteConfig: project.vite.config,
      ofRoot,
      graph: isUser ? graph : undefined,
      define: isBrowser ? (project.vite.config.define ?? {}) : undefined,
    });
  }
  if (!projects.some((project) => project.config === config)) {
    removeOtherLoads(config, { viteConfig: vite.config, graph });
  }
}

/** The projects whose schema is loaded. A restart of `vp test --watch` makes a new list. */
const checkedProjects = new WeakSet<TestProjects>();

/**
 * Make sure that this process has the schema of the `projects` of the run.
 *
 * Vitest calls `configureVitest` after it resolved every project and applied
 * `--project`. The configs loaded their schemas in any order before that. So
 * the projects decide here: the result does not depend on the order, and a
 * project that does not run has no effect.
 */
function loadForProjects(vitest: Vitest, varlock: VarlockModules): void {
  const { projects } = vitest;
  if (checkedProjects.has(projects)) {
    return;
  }
  const { roots, modes, users } = usedSchemas(projects);
  if (roots.length > 0) {
    const schemaRoot = commonSchema(roots);
    if (schemaRoot === undefined) {
      throw schemaConflict(roots);
    }
    const rootMode = rootConfig()?.mode;
    const mode = rootMode !== undefined && modes.includes(rootMode) ? rootMode : modes[0];
    loadForTests(varlock, schemaRoot, mode, users);
    finishTestEnv(vitest, users, varlock.integration.varlockLoadedEnv);
  }
  checkedProjects.add(projects);
}

/** The last global setup of a run (test-env-setup.ts). */
const TEST_ENV_SETUP = normalizePath(path.join(pkgRoot, 'dist/dotenv/test-env-setup.js'));

/**
 * Keep the env of the tests, with the variables that the global setups set. The
 * test workers get the env of this process after the setups, and there varlock
 * writes the values of the last load over the other ones.
 */
function keepTestEnv(varlock: VarlockModules, schemaRoot: string, vitest: Vitest): void {
  const loaded = keepLoadedEnv(varlock, schemaRoot);
  if (loaded === undefined) {
    // Each project reports the error (`checkLoadedEnv`).
    return;
  }
  const { environment, variables } = loaded.request;
  process.env[TEST_ENV_MARK] = environment;
  const start = startEnvironment();
  const given = { ...varlock.userEnv(), ...variables };
  const isOfConfig = (name: string) => given[name] !== start[name];
  const copiesOf = (added: NodeJS.ProcessEnv) => unresolvedCopies(added, schemaRoot, environment);
  let tests = loaded;
  const ensure = () => {
    const names = loadSetupVariables(varlock, schemaRoot, { tests, isOfConfig, copiesOf });
    if (names.length > 0) {
      const next = keepLoadedEnv(varlock, schemaRoot);
      if (next === undefined) {
        throw hookError(
          `A global setup sets ${names.join(', ')}, and the env is not valid with that. Fix the varlock errors above.`,
        );
      }
      tests = next;
    }
    tests.load();
    delete process.env[BUILD_PHASE];
  };
  recordTestEnv({
    ensure,
    run(action) {
      if (loadFailed(varlock.integration)) {
        // `run` cannot give a failed load back, and no command uses its env.
        ensure();
      }
      return tests.run(action);
    },
  });
  // Vitest runs the setups of the root config last, and calls no hook for it.
  const last = vitest.getRootProject().config.globalSetup;
  const setups = [last, ...vitest.projects.map(({ config }) => config.globalSetup)].flat();
  if (Array.isArray(last) && setups.length > 0 && !last.includes(TEST_ENV_SETUP)) {
    last.push(TEST_ENV_SETUP);
  }
}

/**
 * Keep the env of the tests, `graph`, in a worker, where a test file calls a
 * command. A command starts and ends with the variables that the test set, as in
 * a shell.
 */
export function keepWorkerEnv(
  varlock: VarlockModules,
  schemaRoot: string,
  graph: LoadedEnvGraph,
): void {
  const tests = keepInheritedEnv(varlock, schemaRoot, graph);
  if (tests !== undefined) {
    recordTestEnv({
      startCommand: () => requestVariables(tests),
      ensure() {
        returnToTests(varlock, tests);
        delete process.env[BUILD_PHASE];
      },
      run: tests.run,
    });
  }
}

/** End the env of a command in a test process: a build that runs gets its own, or else the tests. */
export function endCommandEnv(): void {
  const ensure = [...processState().runningBuilds].at(-1) ?? ensureTestEnv;
  ensure();
}

/** The plugins that get the first and the last hook of a command. */
type OuterPlugins = Record<'main' | 'integration', Plugin>;

/**
 * End the env of a build in a test process when its output is complete. The
 * global setup or the test goes on then. For example, it fills the database of
 * the tests, and must not find the one of `.env.production` in `process.env`.
 *
 * When a plugin fails in `closeBundle`, Vite does not call the last hook. So the
 * build does not count as one that runs from the first `closeBundle` hook on, and
 * the next command then gives the env back.
 */
export function endEnvAfterBuild(
  { main, integration }: OuterPlugins,
  ensureOwnEnv: () => void,
): void {
  const { runningBuilds } = processState();
  main.buildStart = {
    order: 'post',
    sequential: true,
    handler() {
      runningBuilds.add(ensureOwnEnv);
      ensureOwnEnv();
    },
  };
  main.closeBundle = {
    order: 'pre',
    sequential: true,
    handler: () => void runningBuilds.delete(ensureOwnEnv),
  };
  // After the plugins that render pages in this hook.
  integration.closeBundle = {
    order: 'post',
    sequential: true,
    handler: endCommandEnv,
  };
}

/**
 * End the env of a dev server in a test process when Vite has its config. The
 * server code runs next to the tests, and reads the same variables. `onEnd` runs
 * before the process gets the other env.
 */
export function endEnvAfterConfig({ integration }: OuterPlugins, onEnd: () => void): void {
  const configResolved = handlerOf(integration.configResolved);
  integration.configResolved = async function (config) {
    // Vite calls this hook of the other plugins before this one goes on.
    await configResolved?.call(this, config);
    onEnd();
    endCommandEnv();
  };
}

/** The values that the integration writes into code, as a part of a cache key. */
function inlinedValuesKey(graph: LoadedEnvGraph | undefined): string {
  const inlined = Object.entries(graph?.config ?? {}).filter(([, item]) => isInlined(item));
  return JSON.stringify(inlined.map(([name, { value }]) => [name, value]));
}

export interface TestHooks {
  main: Required<Pick<Plugin, 'configureVitest' | 'transform'>>;
  /** The `transform` hook of the integration, changed for test files. */
  adaptTransform: (hook: Plugin['transform']) => Plugin['transform'];
}

/**
 * The hooks of a config that Vitest resolves. They make the integration work
 * for each test file, and keep the module cache of Vitest right, which stores
 * transformed modules on disk across runs.
 *
 * - The integration sets up `ENV` in the first module that Vitest transforms.
 *   Every test file runs in an environment of its own, so in the other files,
 *   `ENV` would return `undefined` for a key that the schema does not have,
 *   and `console` would print secrets. So every test file is an entry.
 * - Vitest transforms a test with a DOM library, such as jsdom, for the client,
 *   and runs it in Node.js. There, the entry of a browser would leave out the
 *   part that masks secrets in `console`.
 * - The integration writes public values into the modules that read `ENV`. The
 *   cache key covers the env files, but not a value from the shell, from a
 *   secret manager, or from a function, so a later run would get the old one.
 *
 * `applyEnv` changes and checks the config of one project.
 */
export function testHooks(
  varlock: VarlockModules,
  options: VarlockPluginOptions,
  applyEnv: (config: ResolvedConfig) => void,
): TestHooks {
  // Inline projects can share the server of the root config, and its plugins.
  const projects = new Set<TestProject>();
  /** The test files and setup files, and whether each one runs in Node.js. */
  const entries = new Map<string, boolean>();
  const projectsOf = (file: string, code: string) =>
    [...projects].filter(
      (project) =>
        project.config.setupFiles.includes(file) || project.matchesTestGlob(file, () => code),
    );
  const main: TestHooks['main'] = {
    configureVitest({ project, vitest, defineCacheKeyGenerator }) {
      loadForProjects(vitest, varlock);
      options.rootDir = loadedSchemaRoot();
      if (options.rootDir !== undefined) {
        keepTestEnv(varlock, options.rootDir, vitest);
      }
      applyEnv(project.vite.config);
      projects.add(project);
      defineCacheKeyGenerator(({ sourceCode }) =>
        /\bENV\b/.test(sourceCode)
          ? runWithTestEnv(() => inlinedValuesKey(varlock.integration.varlockLoadedEnv))
          : undefined,
      );
    },
    transform: {
      order: 'pre',
      handler(code, id) {
        const users = entries.has(id) ? [] : projectsOf(id.split('?')[0], code);
        if (users.length > 0) {
          entries.set(id, !users.some((project) => project.isBrowserEnabled()));
          options.ssrEntryModuleIds?.push(id);
        }
      },
    },
  };
  return {
    main,
    adaptTransform(hook) {
      const transform = typeof hook === 'object' ? hook.handler : hook;
      return (
        transform &&
        function (code, id, context) {
          const isServerCode = isServer(this.environment, context) || entries.get(id) === true;
          // A copy of all options would read `ssr`, and Vite 8 can warn about that.
          const ssr = { value: isServerCode };
          return transform.call(this, code, id, context && Object.create(context, { ssr }));
        }
      );
    },
  };
}
