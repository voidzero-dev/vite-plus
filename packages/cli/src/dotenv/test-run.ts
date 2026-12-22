// `vp test`: one schema for all projects of a run, and `ENV` in each test file.

import path from 'node:path';

import type { Plugin, ResolvedConfig } from 'vite';
import { normalizePath } from 'vite';
import type { TestProject } from 'vitest/node';

import { hookError } from '../utils/error.ts';
import { displayRelative, pkgRoot } from '../utils/path.ts';
import { withoutCopies } from './copied-env.ts';
import type { LoadedEnvGraph, VarlockPluginOptions } from './integration.ts';
import { BUILD_PHASE, isInlined } from './integration.ts';
import { keepLoadedEnv, loadSchema } from './load-schema.ts';
import type { TestProjects } from './process-schema.ts';
import { includesSchema, loadedSchemaRoot, rootConfig, usedSchemas } from './process-schema.ts';
import ensureTestEnv, { recordTestEnv } from './test-env-setup.ts';
import type { VarlockModules } from './varlock-modules.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';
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

/** The names of the items that not all of `environments` set to the same value. */
function differentItems(
  { integration, userEnv }: VarlockModules,
  environments: ReadonlyArray<NodeJS.ProcessEnv>,
): Array<string> {
  const shell = userEnv();
  return Object.keys(integration.varlockLoadedEnv?.config ?? {}).filter((name) => {
    const values = environments.map((testEnv) => (name in testEnv ? testEnv : shell)[name]);
    return new Set(values).size > 1;
  });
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
  const environments = projects.map(({ config, vitest }) =>
    withoutCopies({ ...vitest.config.env, ...config.env }, schemaRoot, mode, varlock.userEnv()),
  );
  const testEnv: NodeJS.ProcessEnv = {};
  for (const environment of environments.toReversed()) {
    Object.assign(testEnv, environment);
  }
  loadSchema(varlock, schemaRoot, { mode, testEnv });
  const names = differentItems(varlock, environments);
  if (names.length > 0) {
    warnOnce(
      projects[0].vite.config,
      `Not all test projects have the same ${names.join(', ')} in \`test.env\`. A test run has one env, so each test gets the value of the first project that sets it. To test a project with its own values, run it alone: \`vp test --project <name>\`.`,
    );
  }
}

/** The projects whose schema is loaded. A restart of `vp test --watch` makes a new list. */
const checkedProjects = new WeakSet<TestProjects>();

/**
 * Make sure that this process has the schema of `projects`, those that run.
 *
 * Vitest calls `configureVitest` after it resolved every project and applied
 * `--project`. The configs loaded their schemas in any order before that. So
 * the projects decide here: the result does not depend on the order, and a
 * project that does not run has no effect.
 */
function loadForProjects(projects: TestProjects, varlock: VarlockModules): void {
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
  }
  checkedProjects.add(projects);
}

/** The last global setup of a run (test-env-setup.ts). */
const TEST_ENV_SETUP = normalizePath(path.join(pkgRoot, 'dist/dotenv/test-env-setup.js'));

/**
 * Give the tests the env of this run also after a global setup that calls
 * `build()`, `preview()`, or `createServer()`. Each of them loads the env of
 * its own mode into this process, which gives its env to the test workers.
 */
function keepTestEnv(
  varlock: VarlockModules,
  schemaRoot: string,
  projects: ReadonlyArray<TestProject>,
): void {
  const ensureLoaded = keepLoadedEnv(varlock, schemaRoot);
  recordTestEnv(() => {
    ensureLoaded();
    delete process.env[BUILD_PHASE];
  });
  for (const { config } of projects) {
    const files = config.globalSetup;
    if (Array.isArray(files) && files.length > 0 && !files.includes(TEST_ENV_SETUP)) {
      files.push(TEST_ENV_SETUP);
    }
  }
}

const inlinedValues = new WeakMap<LoadedEnvGraph, string>();

/** The values that the integration writes into code, as a part of a cache key. */
function inlinedValuesKey(graph: LoadedEnvGraph): string {
  let key = inlinedValues.get(graph);
  if (key === undefined) {
    const inlined = Object.entries(graph.config).filter(([, item]) => isInlined(item));
    key = JSON.stringify(inlined.map(([name, { value }]) => [name, value]));
    inlinedValues.set(graph, key);
  }
  return key;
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
      loadForProjects(vitest.projects, varlock);
      options.rootDir = loadedSchemaRoot();
      if (options.rootDir !== undefined) {
        // Vitest runs the setup of the root config last, and calls no hook for it.
        keepTestEnv(varlock, options.rootDir, [project, vitest.getRootProject()]);
      }
      applyEnv(project.vite.config);
      projects.add(project);
      defineCacheKeyGenerator(({ sourceCode }) => {
        const graph = varlock.integration.varlockLoadedEnv;
        return graph !== undefined && /\bENV\b/.test(sourceCode)
          ? inlinedValuesKey(graph)
          : undefined;
      });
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
          // A server that a global setup started can load its env again.
          ensureTestEnv();
          const isServerCode = context?.ssr === true || entries.get(id) === true;
          return transform.call(this, code, id, context && { ...context, ssr: isServerCode });
        }
      );
    },
  };
}
