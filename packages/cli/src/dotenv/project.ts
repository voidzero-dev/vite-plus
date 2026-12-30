// What kind of project gets the schema.

import fs from 'node:fs';
import path from 'node:path';

import type { JsonObject } from '../utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../utils/json-value.ts';
import { displayRelative, isInside, isSamePath } from '../utils/path.ts';
import { findViteConfig } from '../utils/vite-config-lookup.ts';
import type { EnvFiles } from './env-files.ts';
import { findEnvFiles } from './env-files.ts';
import { hasDraft } from './varlock-draft.ts';
import { DOTENV_SCHEMA_FILE, hasDotenvSchema, packageDirectory, varlockRoot } from './varlock.ts';
import type { ProjectConfig, SchemaLookup } from './vite-config.ts';
import { readProjectConfig } from './vite-config.ts';

export interface Project {
  /**
   * The directory of the app, with its Vite config: the nearest one with a `package.json`, or
   * one below it that has a config of its own, such as `client` next to `server`.
   */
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

/**
 * Whether `directory` has a schema that says where the app keeps it. A draft does not:
 * `varlock init` writes it in its working directory.
 */
export const hasAdaptedSchema: SchemaLookup = (directory) =>
  hasDotenvSchema(directory) && !hasDraft(directory);

/** The project in `directory`. `hasSchema` tells whether a directory has a schema. */
function projectIn(directory: string, hasSchema?: SchemaLookup): Project {
  return {
    directory,
    packageJson: readPackageJson(directory),
    config: readProjectConfig(directory, hasSchema),
  };
}

/** The project of the working directory `cwd`. */
export function readProject(cwd: string, hasSchema?: SchemaLookup): Project {
  const project = projectIn(packageDirectory(cwd), hasSchema);
  if (isSamePath(project.directory, cwd) || findViteConfig(cwd) === undefined) {
    return project;
  }
  // `vp dev --config client/vite.config.ts` finds a relative `root` from the package.
  const [app, appFromPackage] = [cwd, project.directory].map((workingDirectory) => ({
    directory: cwd,
    packageJson: project.packageJson,
    config: readProjectConfig(cwd, hasSchema, workingDirectory),
  }));
  const hasRoot = fs.existsSync(schemaLocation(app)?.root ?? cwd);
  const own = hasRoot ? app : appFromPackage;
  return isApp(own, project) ? own : project;
}

/** Whether `directory` is an app itself, and not only the directory with the env files of one. */
export function hasPage(directory: string): boolean {
  return fs.existsSync(path.join(directory, 'index.html'));
}

/** Whether the project is an app with a page, which can be in its Vite root. */
export function isPageApp(project: Project): boolean {
  return hasPage(project.directory) || hasPage(schemaLocation(project)?.root ?? project.directory);
}

/**
 * Whether the Vite config in the directory of `app`, below the package `owner`, is one for an
 * app there. It can also be one more config of the package, as in `config/vite.config.ts`.
 */
function isApp(app: Project, owner: Project): boolean {
  const { directory } = app;
  const { root, source } = schemaLocation(app) ?? { root: directory, source: directory };
  if (isInside(directory, root) && isPageApp(app)) {
    return true;
  }
  const { loaded, examples } = findEnvFiles(directory);
  const hasFiles = loaded.length > 0 || examples.length > 0 || hasDotenvSchema(directory);
  const isOfOwner = isPageApp(owner) || hasEnvDirectory(owner, directory);
  return hasFiles && isSamePath(source, directory) && !isOfOwner;
}

/** Whether the Vite commands of `project` look for a schema in `directory`, and not in its Vite root. */
function hasEnvDirectory(project: Project, directory: string): boolean {
  const location = schemaLocation(project);
  return (
    location !== undefined &&
    isSamePath(location.source, directory) &&
    !isSamePath(location.root, directory)
  );
}

/** The other projects that can use the env files of a directory. */
export interface OtherProjects {
  /** Those whose `envDir` is the directory. */
  apps: Array<Project>;
  /** The config files of those whose `envDir` Vite+ cannot read. */
  unknown: Array<string>;
}

/**
 * The projects in `directories` whose `envDir` is, or can be, `cwd`. An `envDir` above an
 * app, or in another package, has another `package.json` than the app.
 */
export function readOtherProjects(
  cwd: string,
  directories: ReadonlyArray<string>,
  hasSchema?: SchemaLookup,
): OtherProjects {
  const own = readProject(cwd, hasSchema).directory;
  const result: OtherProjects = { apps: [], unknown: [] };
  for (const directory of directories) {
    const app = isSamePath(directory, own) ? undefined : projectIn(directory, hasSchema);
    if (app?.config === undefined) {
      continue;
    }
    if (hasEnvDirectory(app, cwd)) {
      result.apps.push(app);
    } else if (app.config.integration.state === 'unknown' && app.config.setsEnvDir) {
      result.unknown.push(app.config.file);
    }
  }
  return result;
}

/** The projects that read the env files of a directory. */
interface SharedEnvFiles {
  /** The directory of the env files. */
  cwd: string;
  /** The other projects whose `envDir` is `cwd`. */
  apps: ReadonlyArray<Project>;
  /** Whether neither `cwd` nor a directory above it has a `package.json` with varlock. */
  onlyAppsHaveVarlock: boolean;
}

/**
 * The directory of the app or the package that has the types file `file`, a path from
 * `cwd`, or `undefined` for one that all of them can read: it is in the package of the env
 * files. `apps` has the directories in order, so the last one is the nearest.
 */
export function ownerOf(
  { cwd, apps }: Pick<SharedEnvFiles, 'cwd' | 'apps'>,
  file: string,
): string | undefined {
  const typesFile = path.resolve(cwd, file);
  const packageOwner = packageDirectory(path.dirname(typesFile));
  const app = apps.findLast(({ directory }) => isInside(directory, typesFile))?.directory;
  const owner = app !== undefined && isInside(packageOwner, app) ? app : packageOwner;
  return isInside(owner, cwd) ? undefined : owner;
}

/**
 * Which of `typesFiles`, paths from `cwd`, the code of the project in `directory` reads:
 * those for all, and its own. A project without any reads those of the others.
 *
 * The types extend those of the varlock that TypeScript finds from the directory of the
 * file. They have no effect in a project that has another copy of varlock, as in two
 * packages without a workspace.
 */
export function typesFilesFor(
  context: SharedEnvFiles,
  typesFiles: ReadonlyArray<string>,
  directory: string,
): ReadonlyArray<string> {
  const { cwd, onlyAppsHaveVarlock } = context;
  const varlock = varlockRoot(directory);
  if (varlock === undefined && onlyAppsHaveVarlock) {
    return [];
  }
  const usable = typesFiles.filter(
    (file) => varlockRoot(path.dirname(path.resolve(cwd, file))) === varlock,
  );
  const own = new Set([directory, packageDirectory(directory)]);
  const files = usable.filter((file) => {
    const owner = ownerOf(context, file);
    return owner === undefined || own.has(owner);
  });
  return files.length > 0 || onlyAppsHaveVarlock ? files : usable;
}

/** The option in the Vite config of `project` that decides the directory of the schema, when Vite+ cannot read it. */
export function unreadableDirectory({ config }: Project): 'envDir' | 'root' | undefined {
  const integration = config?.integration;
  return integration?.state === 'unknown' &&
    (integration.option === 'envDir' || integration.option === 'root')
    ? integration.option
    : undefined;
}

/** The directory where the Vite commands look for a schema, and the Vite root. */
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
  return hasEnvDirectory(project, cwd) ? project.directory : cwd;
}

/**
 * Whether Vite serves or builds an app for browsers in the project, which has
 * `variables` in its schema. Only then do `VITE_*` variables reach a browser. A
 * server, such as an Express or egg app, has no client code.
 */
function hasClientApp(project: Project, variables: ReadonlyArray<string>): boolean {
  const { scripts } = project.packageJson;
  return (
    isPageApp(project) ||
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

/**
 * Why `init` cannot create a schema in `cwd`, which has the env files `files`. `apps` are the
 * other projects whose `envDir` is `cwd`.
 */
export function layoutProblem(
  cwd: string,
  project: Project,
  files: EnvFiles,
  apps: ReadonlyArray<Project> = [],
): string | undefined {
  const isCwd = (directory: string) => isSamePath(directory, cwd);
  const hasEnvFiles = files.loaded.length > 0 || files.examples.length > 0;
  const location = schemaLocation(project);
  const isSource = location !== undefined && isCwd(location.source);
  const isUsed = hasEnvFiles || apps.length > 0;
  if (!isCwd(project.directory) && !isUsed && !isSource) {
    return `${path.basename(cwd)} has no package.json and no env files. Run \`vp dotenv init\` in ${project.directory}.`;
  }
  const [folder] = files.directories;
  if (folder !== undefined) {
    return `${folder} is a directory, but varlock reads each \`.env.*\` entry as a file. Rename it, then run \`vp dotenv init\` again.`;
  }
  const draft = [project, ...apps]
    .map((app) => (hasEnvDirectory(app, cwd) ? schemaLocation(app)?.root : undefined))
    .find((root) => root !== undefined && hasDraft(root));
  if (draft !== undefined) {
    const file = displayRelative(path.join(draft, DOTENV_SCHEMA_FILE), cwd);
    return `${file} is a draft of \`varlock init\`, and the Vite commands load it in place of a schema here. ${hasDraft(cwd) ? 'Delete it' : 'Move it here'}, then run \`vp dotenv init\` again.`;
  }
  // A schema in the root would take the place of the one in the `envDir`. In
  // another directory, the env files there can be those of a server or another app.
  if (location === undefined || isSource || (!isCwd(location.root) && isUsed)) {
    return undefined;
  }
  const config = displayRelative(project.config?.file ?? '', cwd);
  const directory = displayRelative(location.source, cwd);
  const problem = `${config} reads its env files from ${directory}, so the Vite commands look for ${DOTENV_SCHEMA_FILE} there.`;
  if (!hasDraft(cwd)) {
    return `${problem} Run \`vp dotenv init\` in that directory.`;
  }
  const hasOther = fs.existsSync(path.join(location.source, DOTENV_SCHEMA_FILE));
  return `${problem} ${hasOther ? 'Delete' : 'Move'} the draft of \`varlock init\` ${hasOther ? 'here' : 'there'}, then run \`vp dotenv init\` in that directory.`;
}
