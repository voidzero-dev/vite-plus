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
import { reportLoad, withSummary } from './check.ts';
import type { EnvFiles, EnvFileValues, RunVarlock } from './env-files.ts';
import { environmentsOf, findEnvFiles, readEnvFiles, skippedFiles } from './env-files.ts';
import { parseEnvGraph } from './env-graph.ts';
import { ignoredFiles, includeSchemaInGit } from './git-ignore.ts';
import type { Report } from './init-report.ts';
import {
  createdMessage,
  describeExposures,
  environmentNote,
  exampleValuesNote,
  listed,
  loadErrorWarning,
  printReport,
  secretWarnings,
  trackedSecretsWarning,
} from './init-report.ts';
import { adaptDraft, hasExamplePlaceholder } from './new-schema.ts';
import {
  availableTypesFile,
  ignoreInFormatter,
  includeInTsconfig,
  isUserFile,
  sourceOfTypesFile,
  typesFileState,
} from './project-setup.ts';
import type { Project } from './project.ts';
import { hasClientApp, layoutProblem, otherFramework, readProject } from './project.ts';
import { importsSchema, isPublicByDefault, setTypesFilePath } from './schema-header.ts';
import { itemNames } from './schema-items.ts';
import { installArgs, installCommand, varlockCommand, warnForVersion } from './varlock-cli.ts';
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
  /** Run the varlock of the project and keep its output. */
  varlock: RunVarlock;
  report: Report;
}

const ADD_ITEMS =
  'Add your variables to it, then run `vp dotenv init` again, which writes their types.';

/**
 * Make `package.json` in `directory` list varlock in `dependencies`, and install
 * it. Built server code imports varlock at run time, and `varlock init` runs its
 * own `<package manager> add varlock` when that field does not have it.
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
  process.stderr.write(stderr);
}

interface Draft {
  schema: string;
  /** What `varlock init` printed. */
  output: string;
}

/** The schema that `varlock init` writes, or `undefined` when it fails. */
async function draftSchema(context: InitContext): Promise<Draft | undefined> {
  // `--agent` is the mode without prompts. varlock asks to delete the example
  // file and to review its schema, but `vp dotenv init` changes that schema.
  const result = await trackChanges(
    context,
    ['bunfig.toml'],
    async () => await context.varlock(['init', '--agent']),
  );
  const schema = readTextIfExists(path.join(context.cwd, DOTENV_SCHEMA_FILE));
  if (result.exitCode === 0 && schema !== undefined) {
    return { schema, output: result.stdout.toString('utf8') };
  }
  printOutput(result);
  errorMsg(`\`varlock init\` failed, so Vite+ did not set up ${DOTENV_SCHEMA_FILE}.`);
  return undefined;
}

/** `schema` with a path for its types that no file of the user has. */
function withOwnTypesFile({ cwd, report }: InitContext, schema: string): string {
  const types = typesFileState(cwd, schema);
  // `varlock init` writes one types decorator.
  if (types.status === 'user-file') {
    const [{ file, ownFile }] = types.conflicts;
    report.notes.push(`Kept your ${file}: varlock writes the types to ${ownFile}.`);
    return setTypesFilePath(schema, ownFile);
  }
  const [file] = types.status === 'generated' ? types.typesFiles : [];
  const source = file === undefined ? undefined : sourceOfTypesFile(cwd, file);
  if (file === undefined || source === undefined) {
    return schema;
  }
  const ownFile = availableTypesFile(cwd, file);
  report.notes.push(
    `varlock writes the types to ${ownFile}, because TypeScript skips an ${file} next to ${source}.`,
  );
  return setTypesFilePath(schema, ownFile);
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
  } else if (result.status === 'unknown-root') {
    report.warnings.push(
      `Add the path of ${typesFile} to \`fmt.ignorePatterns\` in the Vite config of the workspace root, because varlock writes that file in its own format.`,
    );
  }
}

/** Set up the files with types that varlock wrote for `schema`: in the type check, not in the formatter. */
function setUpTypes(
  context: InitContext,
  schema: string,
  unloaded: UnloadedSchema | undefined,
): void {
  const { cwd, project, report } = context;
  const types = typesFileState(cwd, schema);
  for (const file of types.status === 'generated' ? types.typesFiles : []) {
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
function unloadedByVite({ cwd, project }: InitContext): UnloadedSchema | undefined {
  // Only a Vite config that is there can have a use next to another framework.
  return project.config === undefined && otherFramework(project) !== undefined
    ? undefined
    : unloadedSchema(cwd, project.config);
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
      `Git does not ignore ${listed(visible)}, so a commit can have the values. Add \`*.local\` to .gitignore.`,
    );
  }
}

/** Say which files with a value of one of `secrets` Git has. `checkGit` names the local files. */
function reportTrackedSecrets(
  { cwd, report }: InitContext,
  secrets: ReadonlyArray<string>,
  { sources }: EnvFileValues,
): void {
  const filesOf = (key: string) =>
    (sources.get(key) ?? []).filter((name) => !name.endsWith('.local'));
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

/** Load the new schema for each of `environments`, then without one. Returns the last load. */
async function loadNewSchema(
  { report, varlock }: InitContext,
  environments: ReadonlyArray<string>,
): Promise<{ result: RunCommandResult; summary: string }> {
  // Vite+ shows no value here, so `--agent` keeps the secrets out of its memory.
  const options = ['--agent', '--include-internal'];
  const results = await Promise.all(
    environments.map(async (name) => await varlock(loadGraphArgs(name, ...options))),
  );
  for (const [index, name] of environments.entries()) {
    const graph = parseEnvGraph(results[index].stdout.toString('utf8'));
    report.warnings.push(...loadErrorWarning(graph, name));
  }
  // Each load writes the types, so the one without an environment is the last.
  return await withSummary(
    async (summary) => await varlock(loadGraphArgs(undefined, ...options, ...summary)),
  );
}

/** `files` without the example files that `varlock init` skipped, as its `output` says. */
function withoutSkippedFiles({ report }: InitContext, files: EnvFiles, output: string): EnvFiles {
  const skipped = skippedFiles(output, files.examples);
  if (skipped.length === 0) {
    return files;
  }
  report.warnings.push(
    `varlock cannot read ${listed(skipped)}, so the schema has nothing from ${skipped.length === 1 ? 'it' : 'them'}.`,
  );
  return { ...files, examples: files.examples.filter((name) => !skipped.includes(name)) };
}

/** Create the schema, from the draft that an earlier `varlock init` left, if any. */
async function createSchema(context: InitContext, leftDraft: string | undefined): Promise<number> {
  const { cwd, project, report, varlock } = context;
  const found = findEnvFiles(cwd);
  const env = await readEnvFiles(found, varlock);
  if (env.problems.length > 0) {
    const count = env.problems.length === 1 ? 'an env file' : `${env.problems.length} env files`;
    errorMsg(
      `varlock cannot read ${count}, so Vite+ created no schema:\n${env.problems.map((problem) => `  ${problem}`).join('\n')}`,
    );
    return 1;
  }
  // Before `varlock init`, which adds its own line to `.gitignore` otherwise.
  checkGit(context, found);
  const draft =
    leftDraft === undefined ? await draftSchema(context) : { schema: leftDraft, output: '' };
  if (draft === undefined) {
    return 1;
  }
  const files = withoutSkippedFiles(context, found, draft.output);
  const clientApp = hasClientApp(project, itemNames(draft.schema));
  const created = adaptDraft(draft.schema, { ...env, clientApp });
  const schema = withOwnTypesFile(context, created.schema);
  fs.writeFileSync(path.join(cwd, DOTENV_SCHEMA_FILE), schema);
  if (created.exposures.size === 0) {
    passMsg(
      `Created ${DOTENV_SCHEMA_FILE} without items, because no env file and no code has a variable`,
    );
    printReport(report);
    log(ADD_ITEMS);
    return 0;
  }

  const types = typesFileState(cwd, schema);
  const { result, summary } = await trackChanges(
    context,
    types.status === 'generated' ? types.typesFiles : [],
    async () => await loadNewSchema(context, environmentsOf(files)),
  );
  const graph = parseEnvGraph(result.stdout.toString('utf8'));
  if (graph === undefined) {
    printOutput(result);
    errorMsg(`varlock cannot load the new ${DOTENV_SCHEMA_FILE}.`);
    return 1;
  }
  report.warnings.push(...loadErrorWarning(graph));
  const unloaded = clientApp ? unloadedByVite(context) : undefined;
  setUpTypes(context, schema, unloaded);
  reportUnloaded(context, unloaded);

  // Only names that varlock reads too: a line of a value can look like an item.
  const isItem = (key: string) => Object.hasOwn(graph.config, key);
  const exposures = [...created.exposures].filter(([key]) => isItem(key));
  if (clientApp) {
    report.warnings.push(...secretWarnings(exposures, env));
  }
  reportTrackedSecrets(
    context,
    exposures.flatMap(([key, exposure]) => (exposure === 'sensitive' ? [key] : [])),
    env,
  );
  report.notes.push(
    ...exampleValuesNote(created.moved.filter(isItem), created.removed.filter(isItem)),
  );
  const [example] = files.examples;
  if (example !== undefined) {
    report.notes.push(`${DOTENV_SCHEMA_FILE} takes the place of ${example}, which you can delete.`);
  }
  report.notes.push(...environmentNote(files, schema, clientApp));

  passMsg(createdMessage(new Map([...created.sources].filter(([key]) => isItem(key))), files, env));
  const { rows, notes } = describeExposures(exposures, clientApp);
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
    const isTaken =
      isUserFile(path.join(cwd, 'env.d.ts')) || sourceOfTypesFile(cwd, 'env.d.ts') !== undefined;
    const file = isTaken ? availableTypesFile(cwd, 'env.d.ts') : 'env.d.ts';
    report.notes.push(
      `${DOTENV_SCHEMA_FILE} writes no types for \`ENV\`. To get them, add \`# @generateTsTypes(path=${file}, importMetaEnv=none)\` to its header, then run \`vp dotenv init\` again.`,
    );
  }
}

/** Set up the project for the existing `schema`, and point out what Vite+ would set differently. */
async function setUpSchema(context: InitContext, schema: string): Promise<number> {
  const { cwd, project, report } = context;
  const files = findEnvFiles(cwd);
  const keys = itemNames(schema);
  if (keys.length === 0 && !importsSchema(schema)) {
    checkGit(context, files);
    passMsg(`Kept ${DOTENV_SCHEMA_FILE}, which has no items`);
    printReport(report);
    log(ADD_ITEMS);
    return 0;
  }
  const clientApp = hasClientApp(project, keys);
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
    setUpTypes(context, schema, unloaded);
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
      `Each item of ${DOTENV_SCHEMA_FILE} without \`@sensitive\` is public (\`@defaultSensitive=false\`), so client code can read it. To make only \`VITE_*\` items public, as Vite does, set \`@defaultSensitive=inferFromPrefix('VITE_')\`.`,
    );
  }
  checkGit(context, files);
  reportUnloaded(context, unloaded);
  report.notes.push(...environmentNote(files, schema, clientApp));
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
  // `varlock init` writes `.env.schema` in the working directory, which varlock
  // does not load when `varlock.loadPath` names another path.
  const loadPaths = otherLoadPaths(cwd);
  if (loadPaths !== undefined) {
    const paths = loadPaths.map((entry) => displayRelative(entry, cwd) || '.').join(', ');
    errorMsg(
      `package.json sets \`varlock.loadPath\` to ${paths}, so varlock does not look for ${DOTENV_SCHEMA_FILE} here. \`vp dotenv init\` does not support this layout yet: write the schema there yourself and run \`${await installCommand(cwd)}\`, or remove \`varlock.loadPath\`.`,
    );
    return 1;
  }
  const project = readProject(cwd);
  // A schema with the placeholder of varlock is the draft of a run that stopped,
  // or of a plain `varlock init`.
  const isNew = original === undefined || hasExamplePlaceholder(original);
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
    varlock: async (argv, without = []) =>
      await runCommandSilently(varlockCommand(varlock, argv, cwd, withoutVariables(envs, without))),
    report: { changed: [], notes: [], warnings: [] },
  };
  return isNew ? await createSchema(context, original) : await setUpSchema(context, original ?? '');
}
