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
import { displayRelative } from '../utils/path.ts';
import { errorMsg, log, passMsg } from '../utils/terminal.ts';
import { changedItems } from './changed-values.ts';
import { reportLoad, withSummary } from './check.ts';
import { namesInCode } from './code-names.ts';
import type { EnvFiles, EnvFileValues, RunVarlock } from './env-files.ts';
import { environmentsOf, findEnvFiles, readEnvFiles, withoutSourceLines } from './env-files.ts';
import { parseEnvGraph } from './env-graph.ts';
import {
  availableTypesFile,
  isUserFile,
  replacedFiles,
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
import { hasOwnValue, newSchema } from './new-schema.ts';
import { ignoreInFormatter, includeInTsconfig, missingOxfmtIgnore } from './project-setup.ts';
import type { Project } from './project.ts';
import {
  appDirectory,
  clientPrefixes,
  layoutProblem,
  otherFramework,
  readProject,
} from './project.ts';
import {
  importsSchema,
  isPublicByDefault,
  setsCurrentEnv,
  withoutViteDecorators,
} from './schema-header.ts';
import { itemNames } from './schema-items.ts';
import {
  installArgs,
  installCommand,
  isWorkspaceRoot,
  usesBun,
  varlockCommand,
  warnForVersion,
} from './varlock-cli.ts';
import { isVarlockDraft, textOfDraft } from './varlock-draft.ts';
import type { VarlockPackage } from './varlock.ts';
import {
  DOTENV_SCHEMA_FILE,
  findVarlockPackage,
  loadGraphArgs,
  moveVarlockToDependencies,
  otherLoadPaths,
  varlockDependencyField,
  vpCommandLine,
  withVarlockDefaults,
} from './varlock.ts';
import type { UnloadedSchema } from './vite-config.ts';
import { unloadedSchema } from './vite-config.ts';

interface InitContext {
  cwd: string;
  project: Project;
  /** Whether the project is the root of a workspace, whose packages have their own schemas. */
  isWorkspaceRoot: boolean;
  /** Run the varlock of the project and keep its output. */
  varlock: RunVarlock;
  report: Report;
}

const ADD_ITEMS =
  'Add your variables to it, then run `vp dotenv init` again, which writes their types.';

/**
 * Make `package.json` in `directory` list varlock in `dependencies`, and install
 * it. Built server code imports varlock at run time.
 *
 * - Not listed (also when only a workspace root has it): `vp add` at the
 *   range that this vite-plus supports.
 * - Listed in `devDependencies` or `optionalDependencies`: moved, with its
 *   range, because `vp add` keeps it there with bun and Yarn.
 */
async function ensureVarlockDependency({
  directory,
  packageJson,
}: Project): Promise<VarlockPackage | undefined> {
  const packageJsonPath = path.join(directory, 'package.json');
  const field = varlockDependencyField(packageJson);
  const installed = findVarlockPackage(directory);
  if (installed !== undefined && (field === 'dependencies' || !fs.existsSync(packageJsonPath))) {
    return installed;
  }
  let vpArgs = ['install'];
  if (field === undefined) {
    vpArgs = await installArgs(directory);
    log(`Adding varlock to the project dependencies (\`${vpCommandLine(vpArgs)}\`).`);
  } else if (field !== 'dependencies') {
    editJsonFile<JsonObject>(packageJsonPath, (json) => moveVarlockToDependencies(json, field));
    log(
      `Moved varlock from \`${field}\` to \`dependencies\` in package.json, because built server code imports it at run time.`,
    );
  }
  const { exitCode } = await runCommand({
    ...getVpCommand(vpArgs),
    cwd: directory,
    envs: process.env,
  });
  if (exitCode !== 0) {
    errorMsg(
      `Could not install varlock. Run \`${vpCommandLine(vpArgs)}\`, then \`vp dotenv init\` again.`,
    );
    return undefined;
  }
  const varlock = findVarlockPackage(directory);
  if (varlock === undefined) {
    errorMsg(`varlock is not installed in ${directory} after \`${vpCommandLine(vpArgs)}\`.`);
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

/** The file for the types of `ENV` in the app at `cwd`: `env.d.ts`, unless the app has a use for it. */
function availableDefaultTypesFile(cwd: string): string {
  const isTaken =
    isUserFile(path.join(cwd, TYPES_FILE)) || sourceOfTypesFile(cwd, TYPES_FILE) !== undefined;
  return isTaken ? availableTypesFile(cwd, TYPES_FILE) : TYPES_FILE;
}

/** The file for the types in a new schema. The report says why it has another name. */
function chooseTypesFile({ cwd, report }: InitContext): string {
  const file = availableDefaultTypesFile(cwd);
  const source = sourceOfTypesFile(cwd, TYPES_FILE);
  if (isUserFile(path.join(cwd, TYPES_FILE))) {
    report.notes.push(`Kept your ${TYPES_FILE}: varlock writes the types to ${file}.`);
  } else if (source !== undefined) {
    report.notes.push(
      `varlock writes the types to ${file}, because TypeScript skips an ${TYPES_FILE} next to ${source}.`,
    );
  }
  return file;
}

/**
 * Turn off the env files of Bun. It gives their values to each script, where they
 * count as variables of the shell, which win over the files that varlock reads.
 */
async function setUpBun({ cwd, project, report }: InitContext): Promise<void> {
  if (!(await usesBun(project.directory))) {
    return;
  }
  const file = path.join(project.directory, 'bunfig.toml');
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

/** Keep the formatter away from `typesFile`, because varlock writes it again on every load. */
function setUpFormatter(
  { cwd, project, report }: InitContext,
  typesFile: string,
  unloaded: UnloadedSchema | undefined,
): void {
  const root = workspaceRoot(project.directory);
  const result = ignoreInFormatter(cwd, typesFile, project.directory, root);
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
  if (unloaded?.needsVitePlusConfig === true && root === project.directory) {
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

/** Set up `typesFiles`, which varlock wrote: in the type check, not in the formatter. */
function setUpTypes(
  context: InitContext,
  typesFiles: ReadonlyArray<string>,
  unloaded: UnloadedSchema | undefined,
): void {
  const { cwd, project, report } = context;
  for (const file of typesFiles) {
    const typesFile = path.resolve(cwd, file);
    if (!fs.existsSync(typesFile) || isUserFile(typesFile)) {
      report.warnings.push(
        `varlock did not write ${file}. Run \`vp exec varlock codegen\` to see why, then run \`vp dotenv init\` again.`,
      );
      continue;
    }
    const tsconfig = includeInTsconfig(cwd, file, project.directory);
    if (tsconfig.status === 'added') {
      report.changed.push(tsconfig.tsconfig);
    } else if (tsconfig.status === 'manual') {
      report.warnings.push(
        tsconfig.key === undefined
          ? `Make sure that ${tsconfig.tsconfig} includes ${tsconfig.file}, so that TypeScript has the types of \`ENV\`. Vite+ cannot read all files in its \`extends\`.`
          : `Add "${tsconfig.file}" to \`${tsconfig.key}\` in ${tsconfig.tsconfig}, so that TypeScript has the types of \`ENV\`.`,
      );
    } else if (tsconfig.status === 'excluded') {
      report.warnings.push(
        `The entry "${tsconfig.entry}" of \`exclude\` in ${tsconfig.tsconfig} covers ${file}. Change it, so that TypeScript has the types of \`ENV\`.`,
      );
    }
    setUpFormatter(context, file, unloaded);
  }
}

/** The files among `names` that Git does not ignore. None outside a repository. */
function visibleFiles(cwd: string, names: ReadonlyArray<string>): Array<string> {
  const ignored = names.length === 0 ? undefined : ignoredFiles(cwd, names);
  return ignored === undefined ? [] : names.filter((name) => !ignored.has(name));
}

/** Why the Vite commands do not load the schema, in a project that has a use for them. */
function unloadedByVite(context: InitContext): UnloadedSchema | undefined {
  const { cwd, project } = context;
  // Another framework, or the packages of a workspace, have a use for it
  // without a Vite config. A root that is an app itself needs the config.
  const isForPackages = context.isWorkspaceRoot && !fs.existsSync(path.join(cwd, 'index.html'));
  const isUsed = isForPackages || otherFramework(project) !== undefined;
  return project.config === undefined && isUsed ? undefined : unloadedSchema(cwd, project.config);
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

/** Say which files with a value of one of `secrets` Git has. `checkGit` names the local files. */
function reportTrackedSecrets(
  { cwd, report }: InitContext,
  secrets: ReadonlyArray<string>,
  { texts }: EnvFileValues,
): void {
  const filesOf = (key: string) =>
    [...(texts.get(key) ?? [])].flatMap(([name, raw]) =>
      hasOwnValue(raw) && !name.endsWith('.local') ? [name] : [],
    );
  const files = visibleFiles(cwd, [...new Set(secrets.flatMap(filesOf))].toSorted());
  const keys = secrets.filter((key) => filesOf(key).some((name) => files.includes(name)));
  report.warnings.push(...trackedSecretsWarning(files, keys));
}

/** Say when the Vite commands or the framework do not load the schema, which then checks nothing there. */
function reportUnloaded(
  { project, report }: InitContext,
  unloaded: UnloadedSchema | undefined,
): void {
  const framework = otherFramework(project);
  if (framework !== undefined) {
    const { name, command, integration } = framework;
    report.warnings.push(
      `${name} does not read the Vite config, so it does not load this schema. Start it with \`vp dotenv exec -- ${command}\`, or add ${integration}.`,
    );
  }
  if (unloaded !== undefined) {
    const next = unloaded.needsVitePlusConfig ? ' Then run `vp dotenv init` again.' : '';
    report.warnings.push(
      `\`vp dev\`, \`vp build\`, \`vp preview\`, and \`vp test\` do not load this schema, because ${unloaded.reason}. ${unloaded.fix}${next}`,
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

/** Say which values in the env files the app got in another way from Vite until now. */
async function reportChangedValues(
  { cwd, report }: InitContext,
  { graph, ofEnvironments }: NewSchemaLoad,
  { lists }: EnvFileValues,
): Promise<void> {
  const seen = new Set(lists);
  const loads = [{ name: undefined, graph }, ...ofEnvironments];
  for (const { name, graph: loaded } of loads) {
    const changed = loaded === undefined ? [] : await changedItems(cwd, loaded, name);
    const keys = changed.filter((key) => !seen.has(key));
    report.warnings.push(...changedValuesWarning(keys, name));
    if (name === undefined) {
      // The other environments have these files too.
      keys.forEach((key) => seen.add(key));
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
function reportUnknownDirectory({ cwd, project, report }: InitContext): void {
  const { file, integration } = project.config ?? {};
  if (
    file !== undefined &&
    integration?.state === 'unknown' &&
    (integration.option === 'envDir' || integration.option === 'root')
  ) {
    report.warnings.push(
      `\`vp dotenv init\` cannot read \`${integration.option}\` in ${displayRelative(file, cwd)}. If it is another directory, delete ${DOTENV_SCHEMA_FILE} here, and run \`vp dotenv init\` there.`,
    );
  }
}

/** The note about the env files of an environment, when the schema does not select one. */
function selectionNote(files: EnvFiles, schema: string, clientApp: boolean): Array<string> {
  const names = environmentsOf(files).map((environment) => `.env.${environment}`);
  return setsCurrentEnv(schema) ? [] : environmentNote(names, clientApp);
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
  const { cwd, project, report, varlock } = context;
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
  // The new schema keeps the other generators of its text, such as `@generatePythonEnv`.
  const source = exampleFile ?? DOTENV_SCHEMA_FILE;
  const replacedBySchema = replacedFiles(cwd, source, withoutViteDecorators(example), 'load');
  if (replacedBySchema.length > 0) {
    return reportNoSchema(REPLACES_FILES, replacedBySchema);
  }
  checkGit(context, files);
  const keys = itemNames(example);
  // An example file has each variable of the project.
  const inCode = keys.length > 0 ? [] : await namesInCode(cwd, appDirectory(cwd, project), varlock);
  if (inCode === undefined) {
    report.warnings.push(
      'varlock cannot look for variables in the code, so the schema has only those of the env files.',
    );
  }
  const inFiles = [...env.values.keys(), ...env.examples.keys()];
  const names = [...new Set([...inFiles, ...(inCode ?? [])])];
  const publicPrefixes = clientPrefixes(project, [...keys, ...names]);
  const [publicPrefix] = publicPrefixes;
  const clientApp = publicPrefix !== undefined;
  const typesFile = chooseTypesFile(context);
  const { schema, ...created } = newSchema({
    typesFile,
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
    [typesFile],
    async () => await loadNewSchema(context, environmentsOf(files)),
  );
  const { result, summary, graph, ofEnvironments } = load;
  if (graph === undefined) {
    printOutput(result);
    errorMsg(`varlock cannot load the new ${DOTENV_SCHEMA_FILE}.`);
    return 1;
  }
  for (const { name, graph: loaded } of ofEnvironments) {
    report.warnings.push(...loadErrorWarning(loaded, name));
  }
  report.warnings.push(
    ...loadErrorWarning(graph),
    ...listsWarning(env.lists),
    ...unloadableWarning(files.unloadable, clientApp),
  );
  if (clientApp) {
    await reportChangedValues(context, load, env);
  }
  const unloaded = clientApp ? unloadedByVite(context) : undefined;
  setUpTypes(context, [typesFile], unloaded);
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
  reportTrackedSecrets(
    context,
    exposures.flatMap(([key, exposure]) => (exposure === 'sensitive' ? [key] : [])),
    env,
  );
  report.notes.push(
    ...copiedValuesNote(created.copied),
    ...exampleValuesNote(created.moved.filter(isItem), created.removed.filter(isItem)),
    ...defaultsNotes(created.defaults.filter(isItem), env, environmentsOf(files)),
  );
  if (exampleFile !== undefined) {
    report.notes.push(
      `${DOTENV_SCHEMA_FILE} takes the place of ${exampleFile}, which you can delete.`,
    );
  }
  report.notes.push(...selectionNote(files, schema, clientApp));
  if (context.isWorkspaceRoot) {
    report.notes.push(
      `A package of this workspace loads this schema when its own ${DOTENV_SCHEMA_FILE} imports it with \`@import\`, or when the \`envDir\` of its Vite config is this directory.`,
    );
  }

  const isFromCode = inCode?.some((name) => !inFiles.includes(name)) ?? false;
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

/** Say why Vite+ does not write the types of an existing `schema`. */
function reportMissingTypes({ cwd, report }: InitContext, schema: string): void {
  const types = typesFileState(cwd, schema);
  if (types.status === 'user-file') {
    // `varlock codegen` would replace the file.
    for (const { decorator, file, ownFile, types: isTypes } of types.conflicts) {
      report.warnings.push(
        `${file} is your own file, but ${DOTENV_SCHEMA_FILE} writes ${isTypes ? 'the types' : 'code'} to it, so each command that loads the schema replaces it. Change the \`path\` of \`${decorator}(...)\` to ${ownFile}, then run \`vp dotenv init\` again.`,
      );
    }
  } else if (types.status === 'unreadable-path') {
    report.warnings.push(
      `\`vp dotenv init\` cannot read the \`path\` of \`${types.decorator}(...)\` in ${DOTENV_SCHEMA_FILE}, so it did not write that file, which can be one of yours. Use a plain \`path\`, then run \`vp dotenv init\` again.`,
    );
  } else if (types.status !== 'generated') {
    report.notes.push(
      `${DOTENV_SCHEMA_FILE} writes no types for \`ENV\`. To get them, add \`# @generateTsTypes(path=${availableDefaultTypesFile(cwd)}, importMetaEnv=none)\` to its header, then run \`vp dotenv init\` again.`,
    );
  }
}

/** Set up the project for the existing `schema`, and point out what Vite+ would set differently. */
async function setUpSchema(context: InitContext, schema: string): Promise<number> {
  const { cwd, project, report } = context;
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
  const [publicPrefix] = clientPrefixes(project, keys);
  const clientApp = publicPrefix !== undefined;
  const unloaded = clientApp ? unloadedByVite(context) : undefined;
  const types = typesFileState(cwd, schema);
  if (types.status === 'generated') {
    // `codegen` reads the schema without values, which this machine may not have.
    const result = await trackChanges(
      context,
      types.typesFiles,
      async () => await context.varlock(['codegen']),
    );
    if (result.exitCode !== 0) {
      printOutput(result);
      errorMsg(`varlock cannot write the types of ${DOTENV_SCHEMA_FILE}.`);
      return 1;
    }
    setUpTypes(context, types.typesFiles, unloaded);
    for (const file of types.typesFiles) {
      const source = sourceOfTypesFile(cwd, file);
      if (source !== undefined) {
        report.warnings.push(
          `TypeScript skips ${file}, because it is next to ${source}. Change the \`path\` of the types in ${DOTENV_SCHEMA_FILE} to ${availableTypesFile(cwd, file)}.`,
        );
      }
    }
  } else {
    reportMissingTypes(context, schema);
  }
  if (clientApp && isPublicByDefault(schema)) {
    report.warnings.push(
      `Each item of ${DOTENV_SCHEMA_FILE} without \`@sensitive\` is public (\`@defaultSensitive=false\`), so client code can read it. To make only \`${publicPrefix}*\` items public, set \`@defaultSensitive=inferFromPrefix('${publicPrefix}')\`.`,
    );
  }
  checkGit(context, files);
  reportUnloaded(context, unloaded);
  report.notes.push(...selectionNote(files, schema, clientApp));
  passMsg(
    types.status === 'generated'
      ? `Kept ${DOTENV_SCHEMA_FILE}, and set up the project for its types`
      : `Kept ${DOTENV_SCHEMA_FILE}`,
  );
  printReport(report);
  // The check would replace the file of the user that a warning names.
  if (types.status !== 'user-file' && types.status !== 'unreadable-path') {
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
  const project = readProject(cwd);
  // A draft of `varlock init`, or the file of an earlier run that did not end.
  const isNew = original === undefined || isVarlockDraft(original);
  const problem = isNew ? layoutProblem(cwd, project, findEnvFiles(cwd)) : undefined;
  if (problem !== undefined) {
    errorMsg(problem);
    return 1;
  }

  const varlock = await ensureVarlockDependency(project);
  if (varlock === undefined) {
    return 1;
  }
  await warnForVersion(varlock, project.directory);
  const envs = withVarlockDefaults(process.env);
  const context: InitContext = {
    cwd,
    project,
    isWorkspaceRoot: await isWorkspaceRoot(project.directory),
    varlock: async (argv, without = []) =>
      await runCommandSilently(varlockCommand(varlock, argv, cwd, withoutVariables(envs, without))),
    report: { changed: [], notes: [], warnings: [] },
  };
  return isNew ? await createSchema(context, original) : await setUpSchema(context, original ?? '');
}
