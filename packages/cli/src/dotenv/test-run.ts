// `vp test`: one schema for all projects of a run, and `ENV` in each test file.

import path from 'node:path';

import type { Plugin, ResolvedConfig } from 'vite';
import type { TestProject } from 'vitest/node';

import { hookError } from '../utils/error.ts';
import { displayRelative } from '../utils/path.ts';
import type { LoadedEnvGraph, VarlockPluginOptions } from './integration.ts';
import { isInlined } from './integration.ts';
import { loadSchema } from './load-schema.ts';
import {
  isSchemaLoaded,
  isSchemaOff,
  loadedSchemaRoot,
  ownSchemaRoot,
  rootConfigSchema,
} from './process-schema.ts';
import type { VarlockModules } from './varlock-modules.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';

type TestProjects = ReadonlyArray<TestProject>;

/** The schemas that `projects` use, each with the mode of the first project that uses it. */
function usedSchemas(projects: TestProjects): Map<string, string> {
  const modes = new Map<string, string>();
  for (const { vite } of projects) {
    const { config } = vite;
    const root = isSchemaOff(config)
      ? undefined
      : (ownSchemaRoot(config, config.root) ?? rootConfigSchema());
    if (root !== undefined && !modes.has(root)) {
      modes.set(root, config.mode);
    }
  }
  return modes;
}

function schemaConflict(roots: ReadonlyArray<string>): Error {
  const files = roots.map((root) =>
    displayRelative(path.join(root, DOTENV_SCHEMA_FILE), process.cwd()),
  );
  return hookError(
    [
      `The projects of this test run have different schemas: ${files.join(', ')}. One vp process loads one schema, so some tests would get the values of another project. Choose one of these:`,
      `  - Import the schemas with \`@import\` in the ${DOTENV_SCHEMA_FILE} of the workspace root.`,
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
 * `--project`. The first config with a schema loaded it, so that the `config`
 * hooks of its plugins find the values. When that config does not run, the
 * schema of another one replaces it.
 */
function loadForProjects(projects: TestProjects, varlock: VarlockModules): void {
  if (checkedProjects.has(projects)) {
    return;
  }
  const modes = usedSchemas(projects);
  const roots = [...modes.keys()];
  const [first] = modes;
  if (first !== undefined && !roots.some(isSchemaLoaded)) {
    const [root, mode] = first;
    loadSchema(varlock, root, { mode, isTestRun: true });
  }
  if (!roots.every(isSchemaLoaded)) {
    throw schemaConflict(roots);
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

/**
 * The hooks of a config that Vitest resolves. They make the integration work
 * for each test file, and keep the module cache of Vitest right, which stores
 * transformed modules on disk across runs.
 *
 * - The integration sets up `ENV` in the first module that Vitest transforms.
 *   Every test file runs in an environment of its own, so in the other files,
 *   `ENV` would return `undefined` for a key that the schema does not have,
 *   and `console` would print secrets. So every test file is an entry.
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
): Required<Pick<Plugin, 'configureVitest' | 'transform'>> {
  // Inline projects can share the server of the root config, and its plugins.
  const projects = new Set<TestProject>();
  const entries = new Set<string>();
  const isEntry = (file: string, code: string) =>
    [...projects].some(
      (project) =>
        project.config.setupFiles.includes(file) || project.matchesTestGlob(file, () => code),
    );
  return {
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
        if (!entries.has(id) && isEntry(id.split('?')[0], code)) {
          entries.add(id);
          options.ssrEntryModuleIds?.push(id);
        }
      },
    },
  };
}
