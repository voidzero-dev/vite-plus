// `vp test`: one schema for all projects of a run, and `ENV` in each test file.

import path from 'node:path';

import type { Plugin, ResolvedConfig } from 'vite';
import type { TestProject } from 'vitest/node';

import { hookError } from '../utils/error.ts';
import { displayRelative } from '../utils/path.ts';
import type { LoadedEnvGraph, VarlockPluginOptions } from './integration.ts';
import { isInlined } from './integration.ts';
import { loadSchema } from './load-schema.ts';
import type { TestProjects } from './process-schema.ts';
import { includesSchema, loadedSchemaRoot, rootConfig, usedSchemas } from './process-schema.ts';
import type { VarlockModules } from './varlock-modules.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';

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
  const { roots, modes } = usedSchemas(projects);
  if (roots.length > 0) {
    const schemaRoot = commonSchema(roots);
    if (schemaRoot === undefined) {
      throw schemaConflict(roots);
    }
    const rootMode = rootConfig()?.mode;
    const mode = rootMode !== undefined && modes.includes(rootMode) ? rootMode : modes[0];
    loadSchema(varlock, schemaRoot, { mode });
  }
  checkedProjects.add(projects);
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
          const isServerCode = context?.ssr === true || entries.get(id) === true;
          return transform.call(this, code, id, context && { ...context, ssr: isServerCode });
        }
      );
    },
  };
}
