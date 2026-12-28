// What kind of project gets the schema.

import fs from 'node:fs';
import path from 'node:path';

import type { JsonObject } from '../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../utils/json-value.ts';
import { displayRelative } from '../utils/path.ts';
import type { EnvFiles } from './env-files.ts';
import { DOTENV_SCHEMA_FILE, packageDirectory } from './varlock.ts';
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
// `vite build`, or `vite` with options or a root. `vp -C . build` names the app
// of a workspace root. Not `vp run build`, which names a task, or `vite-node`
// and `vitepress`.
const CLIENT_APP_COMMAND =
  /(?:^|[\s;&|("'])(?:vp|vite-plus)\s+(?:-C\s*\.\s+)?(?:dev|build|preview)\b|(?:^|[\s;&|("'])vite(?=["']|\s*$|\s*[;&|)]|\s+(?:dev|serve|build|preview)\b|\s+[-./])/;

/** Packages that render in a browser, or that build an app for one with Vite. */
const CLIENT_PACKAGE =
  /^(?:react-dom|vue|svelte|solid-js|preact|lit|@angular\/core|astro|nuxt|next|@sveltejs\/kit|@remix-run\/react|@react-router\/dev)$/;

/**
 * The prefixes that only a client app uses. `PUBLIC_` is the one of Astro and
 * SvelteKit, but a server can have a `PUBLIC_URL` or a `PUBLIC_KEY` too.
 */
const CLIENT_VARIABLE = /^(?:VITE|NEXT_PUBLIC|NUXT_PUBLIC)_/;

/** The packages in both dependency fields of the project. */
function packageNames({ packageJson }: Project): Array<string> {
  return [packageJson.dependencies, packageJson.devDependencies].flatMap((packages) =>
    isObjectValue(packages) ? Object.keys(packages) : [],
  );
}

/** The project of the working directory `cwd`. */
export function readProject(cwd: string): Project {
  const directory = packageDirectory(cwd);
  return {
    directory,
    packageJson: readPackageJson(directory),
    config: readProjectConfig(directory),
  };
}

/** Whether both paths name the same directory. */
function isSameDirectory(directory: string, other: string): boolean {
  return path.resolve(directory) === path.resolve(other);
}

/**
 * The directory where the Vite commands look for a schema, and the Vite root. The
 * schema can exist already, as a draft of `varlock init` or of an earlier `init`.
 */
function schemaLocation({ config }: Project): { root: string; source: string } | undefined {
  const integration = config?.integration;
  switch (integration?.state) {
    case 'loads':
      return { root: integration.root, source: integration.schemaRoot };
    case 'no-schema':
      return { root: integration.root, source: integration.envDirectory };
    default:
      return undefined;
  }
}

/**
 * The directory with the code that gets the env files in `cwd`: the project, when
 * `cwd` is only the `envDir` of its Vite config. The env files in another directory
 * of the project can be those of a server there.
 */
export function appDirectory(cwd: string, project: Project): string {
  const location = schemaLocation(project);
  const isEnvDirectory =
    location !== undefined &&
    isSameDirectory(location.source, cwd) &&
    !isSameDirectory(location.root, cwd);
  return isEnvDirectory ? project.directory : cwd;
}

/**
 * Whether Vite serves or builds an app for browsers in the project, which has
 * `variables` in its schema. Only then do `VITE_*` variables reach a browser. A
 * server, such as an Express or egg app, has no client code.
 */
function hasClientApp(project: Project, variables: ReadonlyArray<string>): boolean {
  const { scripts } = project.packageJson;
  return (
    fs.existsSync(path.join(project.directory, 'index.html')) ||
    variables.some((name) => CLIENT_VARIABLE.test(name)) ||
    (isObjectValue(scripts) &&
      Object.values(scripts).some(
        (command) => typeof command === 'string' && CLIENT_APP_COMMAND.test(command),
      )) ||
    packageNames(project).some((name) => CLIENT_PACKAGE.test(name))
  );
}

/** A framework with a config file of its own, which does not read the Vite config. */
export interface Framework {
  name: string;
  /** The command that starts its dev server. */
  command: string;
  /** The package that loads a schema in it. */
  integration: string;
  /** The prefix of the variables that it gives to client code. */
  publicPrefix: string;
}

const FRAMEWORKS: ReadonlyArray<
  [packageName: string, name: string, integration: string, publicPrefix: string]
> = [
  ['next', 'Next.js', '@varlock/nextjs-integration', 'NEXT_PUBLIC_'],
  ['nuxt', 'Nuxt', '@varlock/nuxt-integration', 'NUXT_PUBLIC_'],
  ['astro', 'Astro', '@varlock/astro-integration', 'PUBLIC_'],
];

/** The framework of the project that does not read the Vite config, if it has one. */
export function otherFramework(project: Project): Framework | undefined {
  const names = packageNames(project);
  const [framework] = FRAMEWORKS.flatMap(([packageName, name, integration, publicPrefix]) =>
    names.includes(packageName)
      ? [{ name, command: `${packageName} dev`, integration, publicPrefix }]
      : [],
  );
  return framework;
}

/**
 * The prefixes of the variables that the client code of the project reads. The
 * schema header takes the first one, because `inferFromPrefix` has no list.
 * Empty for a project without a client app, which has `variables` in its schema.
 */
export function clientPrefixes(
  project: Project,
  variables: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (!hasClientApp(project, variables)) {
    return [];
  }
  const framework = otherFramework(project);
  if (framework !== undefined) {
    return [framework.publicPrefix];
  }
  const { envPrefixes = [] } = project.config ?? {};
  return envPrefixes.length > 0 ? envPrefixes : ['VITE_'];
}

/** Why `init` cannot create a schema in `cwd`, which has the env files `files`. */
export function layoutProblem(cwd: string, project: Project, files: EnvFiles): string | undefined {
  const isCwd = (directory: string) => isSameDirectory(directory, cwd);
  const hasEnvFiles = files.loaded.length > 0 || files.examples.length > 0;
  const location = schemaLocation(project);
  const isSource = location !== undefined && isCwd(location.source);
  if (!isCwd(project.directory) && !hasEnvFiles && !isSource) {
    return `${path.basename(cwd)} has no package.json and no env files. Run \`vp dotenv init\` in ${project.directory}.`;
  }
  const [folder] = files.directories;
  if (folder !== undefined) {
    return `${folder} is a directory, but varlock reads each \`.env.*\` entry as a file. Rename it, then run \`vp dotenv init\` again.`;
  }
  // A schema in the root would take the place of the one in the `envDir`. In
  // another directory, the env files there can be those of a server.
  if (location === undefined || isSource || (!isCwd(location.root) && hasEnvFiles)) {
    return undefined;
  }
  const config = displayRelative(project.config?.file ?? '', cwd);
  return `${config} reads its env files from ${displayRelative(location.source, cwd)}, so the Vite commands look for ${DOTENV_SCHEMA_FILE} there. Run \`vp dotenv init\` in that directory.`;
}
