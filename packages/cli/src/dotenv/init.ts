// `vp dotenv init`: create a schema for the env files of a project, and set up
// the project for it. An existing schema stays as it is.

import fs from 'node:fs';
import path from 'node:path';

import { findMonorepoRoot } from '../../binding/index.js';
import type { RunCommandResult } from '../utils/command.ts';
import { getVpCommand, runCommand, runCommandSilently } from '../utils/command.ts';
import { errorCode, errorMessage } from '../utils/error.ts';
import type { JsonObject } from '../utils/json-value.ts';
import { editJsonFile } from '../utils/json.ts';
import { displayRelative, isInside, isSamePath } from '../utils/path.ts';
import { errorMsg, log, passMsg } from '../utils/terminal.ts';
import { changedItems } from './changed-values.ts';
import { reportLoad, withSummary } from './check.ts';
import { namesInCode } from './code-names.ts';
import type { EnvFiles, EnvFileValues, ExampleInUse, RunVarlock } from './env-files.ts';
import {
  environmentsOf,
  examplesInUse,
  findEnvFiles,
  possibleFiles,
  readEnvFiles,
  selectsEnvironment,
  withoutSourceLines,
} from './env-files.ts';
import { parseEnvGraph } from './env-graph.ts';
import { environmentErrors } from './environment-errors.ts';
import {
  availableTypesFile,
  isUserFile,
  moduleHiddenBy,
  replacedFiles,
  replacementWarnings,
  sourceOfTypesFile,
  typesFileState,
} from './generated-files.ts';
import { ignoredFiles, includeSchemaInGit } from './git-ignore.ts';
import type { Report } from './init-report.ts';
import {
  changedValuesWarning,
  copiedValuesNote,
  createdMessage,
  defaultsNotes,
  describeExposures,
  environmentNote,
  exampleFileNote,
  exampleValuesNote,
  listed,
  listsWarning,
  loadErrorWarning,
  printReport,
  secretWarnings,
  trackedSecretsWarning,
  unloadableWarning,
} from './init-report.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { loadedPaths } from './integration.ts';
import { hasExample, hasOwnValue, newSchema } from './new-schema.ts';
import type { TsconfigIncludeResult } from './project-setup.ts';
import {
  ignoreInFormatter,
  includeInTestTsconfigs,
  includeInTsconfig,
  missingOxfmtIgnore,
} from './project-setup.ts';
import type { Project } from './project.ts';
import {
  appDirectory,
  clientPrefixes,
  hasAdaptedSchema,
  hasPage,
  isPageApp,
  layoutProblem,
  otherFramework,
  ownerOf,
  readOtherProjects,
  readProject,
  typesFilesFor,
  unreadableDirectory,
} from './project.ts';
import {
  importDecorator,
  importsSchema,
  isPublicByDefault,
  typesDecorator,
  withoutViteDecorators,
} from './schema-header.ts';
import { itemNames } from './schema-items.ts';
import {
  installArgs,
  installCommand,
  isWorkspaceRoot,
  possibleApps,
  usesBun,
  varlockCommand,
  warnForVersion,
} from './varlock-cli.ts';
import { isVarlockDraft, textOfDraft } from './varlock-draft.ts';
import type { VarlockPackage } from './varlock.ts';
import {
  DOTENV_SCHEMA_FILE,
  findVarlockPackage,
  hasDotenvSchema,
  loadGraphArgs,
  moveVarlockToDependencies,
  otherLoadPaths,
  packageDirectory,
  reachesVarlock,
  schemaEntries,
  varlockDependencyField,
  varlockRoot,
  vpCommandLine,
  withVarlockDefaults,
} from './varlock.ts';
import type { UnloadedSchema } from './vite-config.ts';
import { unloadedSchema } from './vite-config.ts';

interface InitContext {
  cwd: string;
  project: Project;
  /** The other projects whose `envDir` is `cwd`. */
  apps: ReadonlyArray<Project>;
  /**
   * Whether only `apps` have varlock, because neither `cwd` nor a directory above it has
   * a `package.json`, as with one `.env` above `frontend` and `backend`.
   */
  onlyAppsHaveVarlock: boolean;
  /** The Vite configs of those whose `envDir` Vite+ cannot read. */
  unknownApps: ReadonlyArray<string>;
  /** Whether the project is the root of a workspace, whose packages have their own schemas. */
  isWorkspaceRoot: boolean;
  /** Run the varlock of the project and keep its output. */
  varlock: RunVarlock;
  report: Report;
}

const ADD_ITEMS =
  'Add your variables to it, then run `vp dotenv init` again, which writes their types.';

/**
 * Make the `package.json` of the project list varlock in `dependencies`, and install
 * it. Built server code imports varlock at run time. `app` names the package of
 * another project than the one of the working directory.
 *
 * - Not listed (also when only a workspace root has it): `vp add` at the
 *   range that this vite-plus supports.
 * - Listed in `devDependencies` or `optionalDependencies`: moved, with its
 *   range, because `vp add` keeps it there with bun and Yarn.
 */
async function ensureVarlockDependency(
  { directory: appDir, packageJson }: Project,
  app?: string,
): Promise<VarlockPackage | undefined> {
  const directory = packageDirectory(appDir);
  const packageJsonPath = path.join(directory, 'package.json');
  const field = varlockDependencyField(packageJson);
  const installed = findVarlockPackage(directory);
  if (installed !== undefined && (field === 'dependencies' || !fs.existsSync(packageJsonPath))) {
    return installed;
  }
  let vpArgs = ['install'];
  if (field === undefined) {
    vpArgs = await installArgs(directory);
    const target = app === undefined ? 'project dependencies' : `dependencies of ${app}`;
    log(`Adding varlock to the ${target} (\`${vpCommandLine(vpArgs)}\`).`);
  } else if (field !== 'dependencies') {
    editJsonFile<JsonObject>(packageJsonPath, (json) => moveVarlockToDependencies(json, field));
    log(
      `Moved varlock from \`${field}\` to \`dependencies\` in ${path.posix.join(app ?? '', 'package.json')}, because built server code imports it at run time.`,
    );
  }
  const { exitCode } = await runCommand({
    ...getVpCommand(vpArgs),
    cwd: directory,
    envs: process.env,
  });
  if (exitCode !== 0) {
    errorMsg(
      `Could not install varlock. Run \`${vpCommandLine(vpArgs)}\`${app === undefined ? '' : ` in ${app}`}, then \`vp dotenv init\` again.`,
    );
    return undefined;
  }
  const varlock = findVarlockPackage(directory);
  if (varlock === undefined) {
    errorMsg(`varlock is not installed in ${directory} after \`${vpCommandLine(vpArgs)}\`.`);
  }
  return varlock;
}

/**
 * Install varlock for the project, and for those of `apps` that do not find it or that list
 * it outside `dependencies`: their code imports it too. The varlock that runs the commands,
 * or `undefined` after an error.
 */
async function installVarlock({
  cwd,
  project,
  apps,
  onlyAppsHaveVarlock,
}: Pick<InitContext, 'cwd' | 'project' | 'apps' | 'onlyAppsHaveVarlock'>): Promise<
  VarlockPackage | undefined
> {
  let varlock: VarlockPackage | undefined;
  if (!onlyAppsHaveVarlock) {
    varlock = await ensureVarlockDependency(project);
    if (varlock === undefined) {
      return undefined;
    }
    await warnForVersion(varlock, project.directory);
  }
  for (const app of apps) {
    // The config of an app can be in a directory below its `package.json`.
    const owner = readProject(app.directory);
    // A production installation of the app alone leaves out its `devDependencies`, also when the
    // workspace root has varlock in its `dependencies`.
    const field = varlockDependencyField(owner.packageJson);
    const mustMove = field !== undefined && field !== 'dependencies';
    // With pnpm, the varlock that this vite-plus finds is not one for the code of the app.
    if (!onlyAppsHaveVarlock && !mustMove && reachesVarlock(app.directory)) {
      continue;
    }
    const name = displayRelative(packageDirectory(owner.directory), cwd);
    const installed = await ensureVarlockDependency(owner, name);
    if (installed === undefined) {
      return undefined;
    }
    await warnForVersion(installed, owner.directory, name);
    varlock ??= installed;
  }
  return varlock;
}

/** The text of `file`, or `undefined` when it does not exist. */
function readTextIfExists(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

/** Run `action`, and add those of `files` that it changed to the report. */
async function trackChanges<T>(
  { cwd, report }: InitContext,
  files: ReadonlyArray<string>,
  action: () => Promise<T>,
): Promise<T> {
  const read = () => files.map((file) => readTextIfExists(path.resolve(cwd, file)));
  const before = read();
  const result = await action();
  const after = read();
  report.changed.push(...files.filter((_, index) => before[index] !== after[index]));
  return result;
}

/** Print what a varlock command that failed wrote. */
function printOutput({ stdout, stderr }: RunCommandResult): void {
  process.stdout.write(stdout);
  process.stderr.write(withoutSourceLines(stderr.toString('utf8')));
}

const TYPES_FILE = 'env.d.ts';

/** A file for the types of `ENV`, as a path from `cwd`. */
interface DefaultTypesFile {
  file: string;
  /** Why it is not an `env.d.ts`, when the app has a use for that one. */
  note: string | undefined;
}

/**
 * The directories for the types of `ENV`: `cwd`, and each app that does not find the same
 * varlock as `cwd`. The types extend those of varlock, so TypeScript must find the one that
 * the code imports from the directory of the file.
 */
function typesDirectories({ cwd, apps, onlyAppsHaveVarlock }: InitContext): Array<string> {
  const directories = apps.map(({ directory }) => directory);
  if (onlyAppsHaveVarlock) {
    return directories;
  }
  const varlock = varlockRoot(cwd);
  return [cwd, ...directories.filter((directory) => varlockRoot(directory) !== varlock)];
}

/** The file for the types of `ENV` in each of `directories`. */
function defaultTypesFiles(
  cwd: string,
  directories: ReadonlyArray<string>,
): Array<DefaultTypesFile> {
  return directories.map((directory) => {
    const name = (file: string) => displayRelative(path.join(directory, file), cwd);
    const source = sourceOfTypesFile(directory, TYPES_FILE);
    const hidden = moduleHiddenBy(directory, TYPES_FILE);
    const isOfUser = isUserFile(path.join(directory, TYPES_FILE));
    if (!isOfUser && source === undefined && hidden === undefined) {
      return { file: name(TYPES_FILE), note: undefined };
    }
    const file = name(availableTypesFile(directory, TYPES_FILE));
    const reason =
      source === undefined
        ? `an import of ./env finds an ${TYPES_FILE} before ${hidden}`
        : `TypeScript skips an ${TYPES_FILE} next to ${source}`;
    return {
      file,
      note: isOfUser
        ? `Kept your ${name(TYPES_FILE)}: varlock writes the types to ${file}.`
        : `varlock writes the types to ${file}, because ${reason}.`,
    };
  });
}

/**
 * Turn off the env files of Bun. It gives their values to each script, where they
 * count as variables of the shell, which win over the files that varlock reads.
 */
async function setUpBun({ cwd, project, report }: InitContext): Promise<void> {
  if (!(await usesBun(project.directory))) {
    return;
  }
  const file = path.join(packageDirectory(project.directory), 'bunfig.toml');
  const text = readTextIfExists(file) ?? '';
  const [settings] = text.split(/^\[/m, 1);
  if (!/^[ \t]*env[ \t]*=/m.test(settings)) {
    fs.writeFileSync(file, `env = false\n${text}`);
    report.changed.push(displayRelative(file, cwd));
  }
}

/**
 * The workspace root that contains `directory`, found as `vp check` finds the
 * root config: `directory` outside a monorepo, or `null` when it is unknown.
 */
function workspaceRoot(directory: string): string | null {
  try {
    return findMonorepoRoot(directory) ?? directory;
  } catch {
    return null;
  }
}

/**
 * Keep the formatter away from `typesFile`, a file of the project in `directory`, because
 * varlock writes it again on every load.
 */
function setUpFormatter(
  { cwd, report }: InitContext,
  typesFile: string,
  directory: string,
  unloaded: UnloadedSchema | undefined,
): void {
  const root = workspaceRoot(directory);
  const result = ignoreInFormatter(cwd, typesFile, directory, root);
  const oxfmt = missingOxfmtIgnore(cwd, typesFile);
  // The warning below already names this entry when the Vite config imports the config of `oxfmt`.
  const isNamed =
    result.status === 'imported' &&
    result.configFile === oxfmt?.configFile &&
    result.pattern === oxfmt.pattern;
  // `oxfmt` also skips the files in `.gitignore`.
  if (oxfmt && !isNamed && ignoredFiles(cwd, [typesFile])?.has(typesFile) !== true) {
    report.notes.push(
      `\`oxfmt\` reads ${oxfmt.configFile} in place of the Vite config. Make sure that \`ignorePatterns\` there also covers '${oxfmt.pattern}', because varlock writes that file in its own format.`,
    );
  }
  if (result.status === 'added') {
    report.changed.push(result.configFile);
    return;
  }
  // The next `init` adds the pattern to the config that the user then has.
  if (unloaded?.needsVitePlusConfig === true && root === directory) {
    return;
  }
  if (result.status === 'no-config') {
    report.notes.push(
      `\`vp fmt\` and \`vp check\` format ${typesFile}, which varlock writes in its own format. To leave it out, set \`fmt.ignorePatterns\` to ['${result.pattern}'] in a new ${result.configFile}.`,
    );
  } else if (result.status === 'manual') {
    const { configFile, pattern } = result;
    report.warnings.push(
      result.reason === 'other-config-types'
        ? `Import \`defineConfig\` or the config type in ${configFile} from \`vite-plus\`: the types of \`vite\` have no \`fmt\`. Then add '${pattern}' to \`fmt.ignorePatterns\`, because varlock writes that file in its own format.`
        : `Add '${pattern}' to \`fmt.ignorePatterns\` in ${configFile}, because varlock writes that file in its own format.`,
    );
  } else if (result.status === 'imported') {
    report.warnings.push(
      `Make sure that \`ignorePatterns\` in ${result.configFile} covers '${result.pattern}', because varlock writes that file in its own format.`,
    );
  } else if (result.status === 'unknown-root') {
    report.warnings.push(
      `Add the path of ${typesFile} to \`fmt.ignorePatterns\` in the Vite config of the workspace root, because varlock writes that file in its own format.`,
    );
  }
}

/** Add `file`, which has the types of `ENV`, to the type check of the app in `directory`. */
function setUpTypeCheck(context: InitContext, file: string, directory: string): void {
  const { cwd, project, apps } = context;
  const others = directory === project.directory ? apps.map((app) => app.directory) : [];
  const tsconfig = includeInTsconfig(cwd, file, directory, others);
  if (tsconfig.status === 'none') {
    // The Vite config of an app can be in a directory below its `package.json`.
    const owner = packageDirectory(directory);
    if (!isSamePath(owner, directory) && !isSamePath(owner, project.directory)) {
      setUpTypeCheck(context, file, owner);
    }
    return;
  }
  reportTsconfig(context, file, tsconfig);
  for (const result of includeInTestTsconfigs(cwd, file, directory)) {
    reportTsconfig(context, file, result);
  }
}

/** Say what happened to a tsconfig that must include `file`, or what the user does with it. */
function reportTsconfig(
  { report }: InitContext,
  file: string,
  tsconfig: TsconfigIncludeResult,
): void {
  if (tsconfig.status === 'added') {
    report.changed.push(tsconfig.tsconfig);
  } else if (tsconfig.status === 'other-packages') {
    report.notes.push(
      `The code of another package gets the types of \`ENV\` when its tsconfig includes ${file}.`,
    );
  } else if (tsconfig.status === 'manual') {
    const entries = tsconfig.entries.map(
      (entry) => `"${entry.file}" to \`${entry.key}\` in ${entry.tsconfig}`,
    );
    report.warnings.push(
      `Add ${entries.join(', or ')}, so that TypeScript has the types of \`ENV\`.`,
    );
  } else if (tsconfig.status === 'unreadable') {
    report.warnings.push(
      `Make sure that ${tsconfig.tsconfig} includes ${tsconfig.file}, so that TypeScript has the types of \`ENV\`. Vite+ cannot read all files in its \`extends\`.`,
    );
  } else if (tsconfig.status === 'no-include') {
    const entries = tsconfig.entries.map(
      ({ include, tsconfig: name }) =>
        `to [${include.map((entry) => JSON.stringify(entry)).join(', ')}] in ${name}`,
    );
    report.warnings.push(
      `Set \`include\` ${entries.join(', or ')}, so that TypeScript has the types of \`ENV\`. Without an \`include\`, it does not look at that file.`,
    );
  } else if (tsconfig.status === 'excluded') {
    report.warnings.push(
      `The entry "${tsconfig.entry}" of \`exclude\` in ${tsconfig.tsconfig} covers ${file}. Change it, so that TypeScript has the types of \`ENV\`.`,
    );
  }
}

/** Set up `typesFiles`, which varlock wrote: in the type check, not in the formatter. */
function setUpTypes(
  context: InitContext,
  typesFiles: ReadonlyArray<string>,
  unloaded: UnloadedProjects,
): void {
  const { cwd, project, apps, report } = context;
  const written = typesFiles.filter((file) => {
    const typesFile = path.resolve(cwd, file);
    const isWritten = fs.existsSync(typesFile) && !isUserFile(typesFile);
    if (!isWritten) {
      report.warnings.push(
        `varlock did not write ${file}. Run \`vp exec varlock codegen\` to see why, then run \`vp dotenv init\` again.`,
      );
    }
    return isWritten;
  });
  // The tsconfig of an app can extend the one of the project, which gets the entry first. A
  // project below its package can also extend the one of an app there.
  const isAbove = (app: Project) => isInside(app.directory, project.directory);
  const above = apps.filter(isAbove);
  const others = apps.filter((app) => !isAbove(app));
  for (const { directory } of [...above, project, ...others]) {
    for (const file of typesFilesFor(context, typesFiles, directory)) {
      if (written.includes(file)) {
        setUpTypeCheck(context, file, directory);
      }
    }
  }
  for (const file of written) {
    const owner = ownerOf(context, file);
    const app = apps.find(({ directory }) => directory === owner) ?? project;
    // `vp fmt` in the package of the project does not read the config of an app below it.
    const directory = app === project ? packageDirectory(app.directory) : app.directory;
    const other = [project, ...apps].find((one) => isSamePath(one.directory, directory));
    setUpFormatter(context, file, directory, other && unloaded.get(other));
  }
}

/** The files among `names` that Git does not ignore. None outside a repository. */
function visibleFiles(cwd: string, names: ReadonlyArray<string>): Array<string> {
  const ignored = names.length === 0 ? undefined : ignoredFiles(cwd, names);
  return ignored === undefined ? [] : names.filter((name) => !ignored.has(name));
}

/** Why the Vite commands do not load the schema, for each project where they do not. */
type UnloadedProjects = ReadonlyMap<Project, UnloadedSchema>;

/**
 * Whether the schema in `cwd` can be for the Vite commands of the project itself. In another
 * directory of it, the schema can be only for the other projects whose `envDir` is `cwd`.
 */
function isForProject(context: InitContext): boolean {
  const { cwd, project, apps, unknownApps } = context;
  const isForOthers = apps.length > 0 || (context.isWorkspaceRoot && unknownApps.length > 0);
  return !isForOthers || hasPage(cwd) || isSamePath(appDirectory(cwd, project), project.directory);
}

/** Whether the project has a use for a schema that its Vite commands load. */
function usesVite(context: InitContext): boolean {
  const { cwd, project, apps } = context;
  if (project.config !== undefined) {
    return isForProject(context);
  }
  // Another framework, or the other packages, have a use for the schema without a
  // Vite config. A directory that is an app itself needs the config.
  const isForPackages = (context.isWorkspaceRoot || apps.length > 0) && !hasPage(cwd);
  return !isForPackages && otherFramework(project) === undefined;
}

/** The projects that have a use for the schema, but whose Vite commands do not load it. */
function unloadedByVite(context: InitContext): UnloadedProjects {
  const { cwd, project, apps } = context;
  const projects = usesVite(context) ? [project, ...apps] : apps;
  const unloaded = new Map<Project, UnloadedSchema>();
  for (const app of projects) {
    const reason = unloadedSchema(cwd, app.config);
    if (reason !== undefined) {
      unloaded.set(app, reason);
    }
  }
  return unloaded;
}

/** `clientPrefixes` for the project and the apps that read the env files here. */
function allClientPrefixes(
  { project, apps }: InitContext,
  variables: ReadonlyArray<string>,
): ReadonlyArray<string> {
  // The header has only the first prefix. A project that is no app itself has the default
  // one, also when it lists the packages of the apps or has scripts that start them.
  // Another framework does not read the `envDir`.
  const isApp =
    isPageApp(project) ||
    otherFramework(project) !== undefined ||
    (project.config?.envPrefixes.length ?? 0) > 0;
  const viteApps = apps.filter((app) => otherFramework(app) === undefined);
  const projects = isApp ? [project, ...viteApps, ...apps] : [...viteApps, ...apps, project];
  return [...new Set(projects.flatMap((app) => clientPrefixes(app, variables)))];
}

/** Say when Git ignores the schema, or has the files with local values. */
function checkGit({ cwd, report }: InitContext, files: EnvFiles): void {
  const schema = includeSchemaInGit(cwd);
  if (schema.status === 'included') {
    report.changed.push('.gitignore');
  } else if (schema.status === 'ignored') {
    report.warnings.push(
      `Git ignores ${DOTENV_SCHEMA_FILE} because of ${schema.rule}. Change that rule, so that your team gets the schema.`,
    );
  }
  const visible = visibleFiles(
    cwd,
    files.loaded.filter((name) => name.endsWith('.local')),
  );
  if (visible.length > 0) {
    report.warnings.push(
      `Git does not ignore ${listed(visible)}, so a commit can have the values. Add \`*.local\` to .gitignore, and run \`git rm --cached ${visible.join(' ')}\` if Git tracks ${visible.length === 1 ? 'it' : 'them'}.`,
    );
  }
}

/** Say which files with a value of one of `secrets` Git has. `examples` can have such a value too. */
function reportTrackedSecrets(
  { cwd, report }: InitContext,
  secrets: ReadonlyArray<string>,
  { texts }: EnvFileValues,
  examples: ReadonlyArray<ExampleInUse>,
  schema: string,
): void {
  const valuesOf = (key: string): Array<{ name: string; raw: string }> => {
    // `checkGit` names the local files.
    const inEnvFiles = [...(texts.get(key) ?? [])].filter(([name]) => !name.endsWith('.local'));
    // Without a load of the file, its secrets are examples.
    const inExamples = examples.flatMap(({ name, use, texts: own }): Array<[string, string]> => {
      const raw = own.get(key);
      return raw === undefined || use === 'uncertain' ? [] : [[name, raw]];
    });
    return [...inEnvFiles, ...inExamples].flatMap(([name, raw]) =>
      hasOwnValue(raw) ? [{ name, raw }] : [],
    );
  };
  const names = secrets.flatMap((key) => valuesOf(key).map(({ name }) => name));
  const files = visibleFiles(cwd, [...new Set(names)].toSorted());
  const visibleValues = (key: string) => valuesOf(key).filter(({ name }) => files.includes(name));
  const keys = secrets.filter((key) => visibleValues(key).length > 0);
  // Git gets the schema too, which has the values of the example file as an `@example`.
  const copied = keys.filter((key) =>
    visibleValues(key).some(({ raw }) => hasExample(schema, key, raw)),
  );
  report.warnings.push(...trackedSecretsWarning(files, keys, copied));
}

/** Say when the Vite commands or a framework do not load the schema, which then checks nothing there. */
function reportUnloaded(
  { cwd, project, apps, report }: InitContext,
  unloaded: UnloadedProjects,
): void {
  for (const app of [project, ...apps]) {
    const framework = otherFramework(app);
    if (framework === undefined) {
      continue;
    }
    const { name, command, integration } = framework;
    const isProject = app === project;
    const place = isProject ? '' : ` in ${displayRelative(app.directory, cwd)}`;
    // Only the Vite commands find a schema through the `envDir`.
    const start = isProject
      ? 'Start'
      : `Add a ${DOTENV_SCHEMA_FILE} there with \`# ${importDecorator(displayRelative(cwd, app.directory))}\`, then start`;
    report.warnings.push(
      `${name}${place} does not read the Vite config, so it does not load this schema. ${start} it with \`vp dotenv exec -- ${command}\`, or add ${integration}.`,
    );
  }
  for (const { reason, fix, needsVitePlusConfig } of unloaded.values()) {
    const next = needsVitePlusConfig ? ' Then run `vp dotenv init` again.' : '';
    report.warnings.push(
      `\`vp dev\`, \`vp build\`, \`vp preview\`, and \`vp test\` do not load this schema, because ${reason}. ${fix}${next}`,
    );
  }
}

/** The result of `varlock load` for a new schema. */
interface NewSchemaLoad {
  result: RunCommandResult;
  summary: string;
  graph: LoadedEnvGraph | undefined;
  /** The result for each environment with env files of its own. */
  ofEnvironments: ReadonlyArray<{ name: string; graph: LoadedEnvGraph | undefined }>;
}

/** Load the new schema for each of `environments`, and without one. */
async function loadNewSchema(
  { varlock }: InitContext,
  environments: ReadonlyArray<string>,
): Promise<NewSchemaLoad> {
  // Vite+ shows no value here, so `--agent` keeps the secrets out of its memory.
  const options = ['--agent', '--include-internal'];
  const ofEnvironments: Array<{ name: string; graph: LoadedEnvGraph | undefined }> = [];
  // One after the other: each load writes the types, and the `.env` of 1Password is
  // a named pipe for one reader. The load without an environment is the last.
  for (const name of environments) {
    const { stdout } = await varlock(loadGraphArgs(name, ...options));
    ofEnvironments.push({ name, graph: parseEnvGraph(stdout.toString('utf8')) });
  }
  const { result, summary } = await withSummary(
    async (summaryFile) => await varlock(loadGraphArgs(undefined, ...options, ...summaryFile)),
  );
  const graph = parseEnvGraph(result.stdout.toString('utf8'));
  return { result, summary, graph, ofEnvironments };
}

/** Say for which items the app got another value from Vite until now. */
async function reportChangedValues(
  { cwd, report }: InitContext,
  { graph, ofEnvironments }: NewSchemaLoad,
  { lists }: EnvFileValues,
): Promise<void> {
  const seen = new Set(lists);
  const loads = [{ name: undefined, graph }, ...ofEnvironments];
  for (const { name, graph: loaded } of loads) {
    const changed = loaded === undefined ? [] : await changedItems(cwd, loaded, name);
    const items = changed.filter(({ key }) => !seen.has(key));
    report.warnings.push(...changedValuesWarning(items, name));
    if (name === undefined) {
      // The other environments have these files too.
      items.forEach(({ key }) => seen.add(key));
    }
  }
}

/**
 * The example file whose text the new schema takes. Git has the schema, so a file
 * that Git ignores gives only the names of its variables.
 */
function chooseExampleFile(
  { cwd, report }: InitContext,
  { examples }: EnvFiles,
): string | undefined {
  const ignored = ignoredFiles(cwd, examples);
  const file = examples.find((name) => ignored?.has(name) !== true);
  const [first] = examples;
  if (file === undefined && first !== undefined) {
    report.warnings.push(
      `Git ignores ${first}, so ${DOTENV_SCHEMA_FILE} has none of its values and comments. If your team can have them, add \`!${first}\` to .gitignore, delete ${DOTENV_SCHEMA_FILE}, and run \`vp dotenv init\` again.`,
    );
  }
  return file;
}

/** Say when the Vite config can have another directory for the schema. `layoutProblem` knows a clear one. */
function reportUnknownDirectory(context: InitContext): void {
  const { cwd, project, report } = context;
  const option = unreadableDirectory(project);
  if (project.config !== undefined && option !== undefined && isForProject(context)) {
    report.warnings.push(
      `\`vp dotenv init\` cannot read \`${option}\` in ${displayRelative(project.config.file, cwd)}. If it is another directory, delete ${DOTENV_SCHEMA_FILE} here, and run \`vp dotenv init\` there.`,
    );
  }
}

/** Say when the new schema can miss the variables of an app whose `envDir` Vite+ cannot read. */
function reportUnknownApps(context: InitContext): void {
  const { cwd, project, unknownApps, isWorkspaceRoot: isRoot, report } = context;
  // The directory of an app with its own config is not the `envDir` of another one.
  if (unknownApps.length > 0 && (isRoot || project.config === undefined)) {
    const configs = unknownApps.map((file) => displayRelative(file, cwd));
    report.notes.push(
      `\`vp dotenv init\` cannot read the \`envDir\` of ${listed(configs)}. If it is this directory, add the variables that only the code there reads to ${DOTENV_SCHEMA_FILE}.`,
    );
  }
}

/** The note about the env files of an environment, when no `@currentEnv` selects one. */
function selectionNote(cwd: string, files: EnvFiles, clientApp: boolean): Array<string> {
  const names = environmentsOf(files).map((environment) => `.env.${environment}`);
  return selectsEnvironment(schemaEntries(cwd)) ? [] : environmentNote(names, clientApp);
}

const REPLACES_FILES = 'varlock would replace your files';

/** The error for a project whose env files give no schema. */
function reportNoSchema(reason: string, details: ReadonlyArray<string>): number {
  errorMsg(
    `${reason}, so Vite+ created no schema:\n${details.map((detail) => `  ${detail}`).join('\n')}`,
  );
  return 1;
}

/** Create the schema. `draft` is the one that a `varlock init` of the user left, if any. */
async function createSchema(context: InitContext, draft: string | undefined): Promise<number> {
  const { cwd, project, apps, report, varlock } = context;
  const files = findEnvFiles(cwd);
  const env = await readEnvFiles(cwd, files, varlock);
  if (env.replaced.length > 0) {
    return reportNoSchema(REPLACES_FILES, env.replaced);
  }
  if (env.problems.length > 0) {
    const count = env.problems.length === 1 ? 'an env file' : `${env.problems.length} env files`;
    return reportNoSchema(`varlock cannot read ${count}`, env.problems);
  }
  const textInDraft = draft === undefined ? '' : textOfDraft(draft);
  const isAdapted = itemNames(textInDraft).length > 0;
  const exampleFile = isAdapted ? undefined : chooseExampleFile(context, files);
  const example =
    exampleFile === undefined ? textInDraft : fs.readFileSync(path.join(cwd, exampleFile), 'utf8');
  // The new schema keeps the other generators of its text, such as `@generatePythonEnv`. Its
  // `@currentEnv` can select any env file here, also the example file itself.
  const schemaFile = path.join(cwd, DOTENV_SCHEMA_FILE);
  const newFiles = possibleFiles(schemaEntries(cwd), {
    file: schemaFile,
    schema: withoutViteDecorators(example),
  });
  const replacedBySchema = newFiles.flatMap((newFile) => {
    const { file } = newFile;
    const name =
      file === schemaFile ? (exampleFile ?? DOTENV_SCHEMA_FILE) : displayRelative(file, cwd);
    return replacedFiles(cwd, name, newFile);
  });
  if (replacedBySchema.length > 0) {
    return reportNoSchema(REPLACES_FILES, [...new Set(replacedBySchema)]);
  }
  checkGit(context, files);
  const keys = itemNames(example);
  // An example file has each variable of the project.
  const directories = [appDirectory(cwd, project), ...apps.map(({ directory }) => directory)];
  const inCode =
    keys.length > 0 ? { names: [], skipped: [] } : await namesInCode(cwd, directories, varlock);
  if (inCode === undefined) {
    report.warnings.push(
      'varlock cannot look for variables in the code, so the schema has only those of the env files.',
    );
  } else if (inCode.skipped.length > 0) {
    const skipped = inCode.skipped.map((directory) => displayRelative(directory, cwd));
    report.notes.push(
      `varlock does not look for variables in ${listed(skipped)}. Add those that only the code there reads to ${DOTENV_SCHEMA_FILE}.`,
    );
  }
  const inFiles = [...env.values.keys(), ...env.examples.keys()];
  const names = [...new Set([...inFiles, ...(inCode?.names ?? [])])];
  const publicPrefixes = allClientPrefixes(context, [...keys, ...names]);
  const [publicPrefix] = publicPrefixes;
  const clientApp = publicPrefix !== undefined;
  const newTypesFiles = defaultTypesFiles(cwd, typesDirectories(context));
  const typesFiles = newTypesFiles.map(({ file }) => file);
  report.notes.push(...newTypesFiles.flatMap(({ note }) => note ?? []));
  const { schema, ...created } = newSchema({
    typesFiles,
    publicPrefixes,
    example,
    names,
    shellNames: new Set(Object.keys(process.env)),
    env,
  });
  fs.writeFileSync(path.join(cwd, DOTENV_SCHEMA_FILE), schema);
  await setUpBun(context);
  if (created.exposures.size === 0) {
    passMsg(
      `Created ${DOTENV_SCHEMA_FILE} without items, because no env file and no code has a variable`,
    );
    printReport(report);
    log(ADD_ITEMS);
    return 0;
  }

  const load = await trackChanges(
    context,
    typesFiles,
    async () => await loadNewSchema(context, environmentsOf(files)),
  );
  const { result, summary, graph, ofEnvironments } = load;
  if (graph === undefined) {
    printOutput(result);
    errorMsg(`varlock cannot load the new ${DOTENV_SCHEMA_FILE}.`);
    return 1;
  }
  for (const { name, graph: loaded } of ofEnvironments) {
    report.warnings.push(...loadErrorWarning(environmentErrors(loaded, graph), name));
  }
  report.warnings.push(
    ...loadErrorWarning(graph),
    ...listsWarning(env.lists),
    ...unloadableWarning(files.unloadable, clientApp),
  );
  if (clientApp) {
    await reportChangedValues(context, load, env);
  }
  const unloaded: UnloadedProjects = clientApp ? unloadedByVite(context) : new Map();
  setUpTypes(context, typesFiles, unloaded);
  reportUnloaded(context, unloaded);
  if (clientApp) {
    reportUnknownDirectory(context);
  }

  // Only names that varlock reads too: a line of a value can look like an item.
  const isItem = (key: string) => Object.hasOwn(graph.config, key);
  const exposures = [...created.exposures].filter(([key]) => isItem(key));
  if (clientApp) {
    report.warnings.push(...secretWarnings(exposures, env, publicPrefixes));
  }
  const inUse = examplesInUse(cwd, files, loadedPaths(graph));
  reportTrackedSecrets(
    context,
    exposures.flatMap(([key, exposure]) => (exposure === 'sensitive' ? [key] : [])),
    env,
    inUse,
    schema,
  );
  report.notes.push(
    ...copiedValuesNote(created.copied),
    ...exampleValuesNote(created.moved.filter(isItem), created.removed.filter(isItem)),
    ...defaultsNotes(created.defaults.filter(isItem), env, environmentsOf(files), inUse),
  );
  if (exampleFile !== undefined) {
    const example = inUse.find(({ name }) => name === exampleFile);
    report.notes.push(exampleFileNote(exampleFile, example));
  }
  report.notes.push(...selectionNote(cwd, files, clientApp));
  if (inCode !== undefined && keys.length === 0) {
    reportUnknownApps(context);
  }
  const configs = apps.flatMap(({ config }) =>
    config !== undefined && unloadedSchema(cwd, config) === undefined ? [config] : [],
  );
  // Vite+ cannot tell where a config such as `mergeConfig(...)` comes from.
  const [loading, unclear] = [true, false].map((isKnown) =>
    configs.flatMap(({ file, exported }) =>
      (exported.kind === 'define-config' && exported.module === 'vite-plus') === isKnown
        ? [displayRelative(file, cwd)]
        : [],
    ),
  );
  if (loading.length > 0) {
    report.notes.push(
      `The \`envDir\` of ${listed(loading)} is this directory, so the Vite commands there load this schema.`,
    );
  }
  if (unclear.length > 0) {
    report.notes.push(
      `The \`envDir\` of ${listed(unclear)} is this directory. The Vite commands there load this schema if the config comes from \`defineConfig\` of \`vite-plus\`.`,
    );
  }
  if (context.isWorkspaceRoot && apps.length === 0) {
    report.notes.push(
      `A package of this workspace loads this schema when its own ${DOTENV_SCHEMA_FILE} imports it with \`@import\`, or when the \`envDir\` of its Vite config is this directory.`,
    );
  }

  const isFromCode = inCode?.names.some((name) => !inFiles.includes(name)) ?? false;
  passMsg(createdMessage(exposures.length, files, isFromCode));
  const { rows, notes } = describeExposures(exposures, publicPrefix);
  printReport({ ...report, notes: [...notes, ...report.notes] }, rows);
  if (graph.errors === undefined) {
    reportLoad(graph, summary, cwd);
  }
  log(
    `Review ${DOTENV_SCHEMA_FILE}. Items without a value there are optional. Mark those that the app needs \`@required\`, so that \`vp dotenv check\` finds a missing value.`,
  );
  if (!clientApp) {
    log('Start the server with `vp dotenv exec -- <command>`, which gives it the values.');
  }
  return 0;
}

/**
 * Say when the schema writes no types, or none for the project or an app that needs its own,
 * such as a new one.
 */
function reportNoTypes(context: InitContext, typesFiles: ReadonlyArray<string>): void {
  const { cwd, apps, onlyAppsHaveVarlock, report } = context;
  const hasTypes = typesFiles.length > 0;
  const own = !onlyAppsHaveVarlock && isForProject(context) ? [cwd] : [];
  const others = [...own, ...apps.map(({ directory }) => directory)].filter(
    (directory) => typesFilesFor(context, typesFiles, directory).length === 0,
  );
  if (hasTypes && others.length === 0) {
    return;
  }
  const directories = hasTypes ? others : typesDirectories(context);
  const lines = defaultTypesFiles(cwd, directories).map(
    ({ file }) => `\`# ${typesDecorator(file)}\``,
  );
  const place = hasTypes
    ? ` in ${listed(others.map((directory) => displayRelative(directory, cwd) || 'this directory'))}`
    : '';
  report.notes.push(
    `${DOTENV_SCHEMA_FILE} writes no types for \`ENV\`${place}. To get them, add ${listed(lines)} to its header, then run \`vp dotenv init\` again.`,
  );
}

/** Set up the project for the existing `schema`, and point out what Vite+ would set differently. */
async function setUpSchema(context: InitContext, schema: string): Promise<number> {
  const { cwd, report } = context;
  const files = findEnvFiles(cwd);
  const keys = itemNames(schema);
  await setUpBun(context);
  if (keys.length === 0 && !importsSchema(schema)) {
    checkGit(context, files);
    passMsg(`Kept ${DOTENV_SCHEMA_FILE}, which has no items`);
    printReport(report);
    log(ADD_ITEMS);
    return 0;
  }
  const [publicPrefix] = allClientPrefixes(context, keys);
  const clientApp = publicPrefix !== undefined;
  const unloaded: UnloadedProjects = clientApp ? unloadedByVite(context) : new Map();
  const types = typesFileState(cwd, schema);
  // `varlock codegen` and each load also write the files of the env files and the imports.
  const replacements = replacementWarnings(cwd, possibleFiles(schemaEntries(cwd)));
  const typesFiles =
    types.status === 'generated' && replacements.length === 0 ? types.typesFiles : [];
  report.warnings.push(...replacements);
  if (replacements.length === 0) {
    reportNoTypes(context, typesFiles);
  }
  if (typesFiles.length > 0) {
    // `codegen` reads the schema without values, which this machine may not have.
    const result = await trackChanges(
      context,
      typesFiles,
      async () => await context.varlock(['codegen']),
    );
    if (result.exitCode !== 0) {
      printOutput(result);
      errorMsg(`varlock cannot write the types of ${DOTENV_SCHEMA_FILE}.`);
      return 1;
    }
    setUpTypes(context, typesFiles, unloaded);
    for (const file of typesFiles) {
      const source = sourceOfTypesFile(cwd, file);
      if (source !== undefined) {
        report.warnings.push(
          `TypeScript skips ${file}, because it is next to ${source}. Change the \`path\` of the types in ${DOTENV_SCHEMA_FILE} to ${availableTypesFile(cwd, file)}.`,
        );
      }
      const hidden = source === undefined ? moduleHiddenBy(cwd, file) : undefined;
      if (hidden !== undefined) {
        report.warnings.push(
          `TypeScript finds ${file} before ${hidden} for the same import. Change the \`path\` of the types in ${DOTENV_SCHEMA_FILE} to ${availableTypesFile(cwd, file)}, and delete ${file}.`,
        );
      }
    }
  }
  if (clientApp && isPublicByDefault(schema)) {
    report.warnings.push(
      `Each item of ${DOTENV_SCHEMA_FILE} without \`@sensitive\` is public (\`@defaultSensitive=false\`), so client code can read it. To make only \`${publicPrefix}*\` items public, set \`@defaultSensitive=inferFromPrefix('${publicPrefix}')\`.`,
    );
  }
  checkGit(context, files);
  reportUnloaded(context, unloaded);
  report.notes.push(...selectionNote(cwd, files, clientApp));
  const hasSetUp = [context.project, ...context.apps].some(
    ({ directory }) => typesFilesFor(context, typesFiles, directory).length > 0,
  );
  passMsg(
    hasSetUp
      ? `Kept ${DOTENV_SCHEMA_FILE}, and set up the project for its types`
      : `Kept ${DOTENV_SCHEMA_FILE}`,
  );
  printReport(report);
  // The check would replace the file of the user that a warning names.
  if (replacements.length === 0) {
    log('Run `vp dotenv check` to validate the values.');
  }
  return 0;
}

/** The name of a variable for a comparison. Windows does not look at its case. */
function comparableName(name: string): string {
  return process.platform === 'win32' ? name.toUpperCase() : name;
}

/** `env` without the variables `names`. */
function withoutVariables(env: NodeJS.ProcessEnv, names: ReadonlyArray<string>): NodeJS.ProcessEnv {
  const excluded = new Set(names.map(comparableName));
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !excluded.has(comparableName(name))),
  );
}

/** Create `.env.schema` in `cwd`, or set up the project for the one that it has. */
export async function runInit(cwd: string): Promise<number> {
  let original: string | undefined;
  try {
    original = readTextIfExists(path.join(cwd, DOTENV_SCHEMA_FILE));
  } catch (error) {
    errorMsg(`Could not read ${DOTENV_SCHEMA_FILE}: ${errorMessage(error)}`);
    return 1;
  }
  // Vite+ writes `.env.schema` in the working directory, which varlock does not
  // load when `varlock.loadPath` names another path.
  const loadPaths = otherLoadPaths(cwd);
  if (loadPaths !== undefined) {
    const paths = loadPaths.map((entry) => displayRelative(entry, cwd) || '.').join(', ');
    errorMsg(
      `package.json sets \`varlock.loadPath\` to ${paths}, so varlock does not look for ${DOTENV_SCHEMA_FILE} here. \`vp dotenv init\` does not support this layout yet: write the schema there yourself and run \`${await installCommand(cwd)}\`, or remove \`varlock.loadPath\`.`,
    );
    return 1;
  }
  // A draft of `varlock init`, or the file of an earlier run that did not end.
  const isNew = original === undefined || isVarlockDraft(original);
  const hasSchema = isNew ? hasAdaptedSchema : hasDotenvSchema;
  const project = readProject(cwd, hasSchema);
  const { apps, unknown } = readOtherProjects(cwd, await possibleApps(cwd), hasSchema);
  const problem = isNew ? layoutProblem(cwd, project, findEnvFiles(cwd), apps) : undefined;
  if (problem !== undefined) {
    errorMsg(problem);
    return 1;
  }

  const onlyAppsHaveVarlock =
    apps.length > 0 &&
    !fs.existsSync(path.join(packageDirectory(project.directory), 'package.json'));
  const varlock = await installVarlock({ cwd, project, apps, onlyAppsHaveVarlock });
  if (varlock === undefined) {
    return 1;
  }
  const envs = withVarlockDefaults(process.env);
  const context: InitContext = {
    cwd,
    project,
    apps,
    onlyAppsHaveVarlock,
    unknownApps: unknown,
    isWorkspaceRoot: await isWorkspaceRoot(project.directory),
    varlock: async (argv, without = []) =>
      await runCommandSilently(varlockCommand(varlock, argv, cwd, withoutVariables(envs, without))),
    report: { changed: [], notes: [], warnings: [] },
  };
  return isNew ? await createSchema(context, original) : await setUpSchema(context, original ?? '');
}
