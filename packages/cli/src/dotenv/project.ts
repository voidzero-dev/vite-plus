// What kind of project gets the schema.

import fs from 'node:fs';
import path from 'node:path';

import type { JsonObject } from '../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../utils/json-value.ts';
import { hasPublicPrefix } from './classify.ts';
import { packageDirectory } from './varlock.ts';
import type { ProjectConfig } from './vite-config.ts';
import { readProjectConfig } from './vite-config.ts';

export interface Project {
  /** The nearest directory with a `package.json`, which has the Vite config. */
  directory: string;
  packageJson: JsonObject;
  config: ProjectConfig | undefined;
}

/** `package.json` in `directory`, or an empty object when it cannot be read. */
function readPackageJson(directory: string): JsonObject {
  try {
    return parseJsonObject(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  } catch {
    return {};
  }
}

// A Vite command that serves or builds a client app, as in `vp build`,
// `vite build`, or `vite` with options or a root. Not `vp run build`, which
// names a task, or `vite-node` and `vitepress`.
const CLIENT_APP_COMMAND =
  /(?:^|[\s;&|("'])(?:vp|vite-plus)\s+(?:dev|build|preview)\b|(?:^|[\s;&|("'])vite(?=["']|\s*$|\s*[;&|)]|\s+(?:dev|serve|build|preview)\b|\s+[-./])/;

/** Packages that render in a browser, or that build an app for one with Vite. */
const CLIENT_PACKAGE =
  /^(?:react-dom|vue|svelte|solid-js|preact|lit|@angular\/core|astro|nuxt|next|@sveltejs\/kit|@remix-run\/react|@react-router\/dev)$/;

/** The project of the working directory `cwd`. */
export function readProject(cwd: string): Project {
  const directory = packageDirectory(cwd);
  return {
    directory,
    packageJson: readPackageJson(directory),
    config: readProjectConfig(directory),
  };
}

/**
 * Whether Vite serves or builds an app for browsers in the project, which has
 * `variables` in its schema. Only then do `VITE_*` variables reach a browser. A
 * server, such as an Express or egg app, has no client code.
 */
export function hasClientApp(project: Project, variables: ReadonlyArray<string>): boolean {
  const { scripts, dependencies, devDependencies } = project.packageJson;
  return (
    fs.existsSync(path.join(project.directory, 'index.html')) ||
    variables.some(hasPublicPrefix) ||
    (isObjectValue(scripts) &&
      Object.values(scripts).some(
        (command) => typeof command === 'string' && CLIENT_APP_COMMAND.test(command),
      )) ||
    [dependencies, devDependencies].some(
      (packages) =>
        isObjectValue(packages) && Object.keys(packages).some((name) => CLIENT_PACKAGE.test(name)),
    )
  );
}
