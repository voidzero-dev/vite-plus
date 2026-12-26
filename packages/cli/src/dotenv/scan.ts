// `vp dotenv scan`: looks for the values of sensitive items in the files of a
// project, with the rules of the scan in `vp build` (`leak-scan.ts`).
//
// `varlock scan` compares each line with the plain value and reads staged files
// from the working tree. It misses a key in PEM format, a value with an escape,
// and a secret that only the Git index has.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { errorMessage } from '../utils/error.ts';
import { findGitRoot } from '../utils/git.ts';
import { displayRelative } from '../utils/path.ts';
import { errorMsg, log, noteMsg, passMsg, warnMsg } from '../utils/terminal.ts';
import type { LocalEnvFile } from './env-files.ts';
import { ENV_FILE, environmentOf, localEnvFiles } from './env-files.ts';
import { ignoreRulesEnv } from './git-ignore.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { loadedPaths } from './integration.ts';
import type { Leak, SensitiveItem } from './leak-scan.ts';
import { findLeaks, isSecret, leakLines, readText, sensitiveItems, textOf } from './leak-scan.ts';
import { itemNames } from './schema-items.ts';
import { DOTENV_SCHEMA_FILE, readSchemas } from './varlock.ts';

export interface ScanOptions {
  cwd: string;
  /** Files, directories, and globs, relative to `cwd`. */
  targets: ReadonlyArray<string>;
  staged: boolean;
  includeIgnored: boolean;
}

/** The result of a scan. */
export interface ScanReport {
  /** The items that the scan looked for. */
  items: ReadonlyArray<SensitiveItem>;
  /** The number of text files that the scan searched. */
  scanned: number;
  leaks: Array<Leak>;
  /** The files of `varlock freeze` that are not encrypted. */
  frozen: Array<string>;
  /** The files and directories that the scan could not read. */
  unreadable: Array<string>;
  /** The env files of other environments with secrets that the scan does not know. */
  unknown: ReadonlyArray<UnknownSecrets>;
}

/** The secrets of an env file that the scan does not look for. */
interface UnknownSecrets {
  file: string;
  /** Those that varlock has to resolve. `undefined` when this user cannot read the file. */
  keys: ReadonlyArray<string> | undefined;
}

interface TextFile {
  file: string;
  content: Buffer;
}

function git(
  cwd: string,
  args: ReadonlyArray<string>,
  options: { input?: string; env?: NodeJS.ProcessEnv } = {},
): Buffer {
  const { error, status, stderr, stdout } = spawnSync('git', args, {
    cwd,
    maxBuffer: Number.POSITIVE_INFINITY,
    ...options,
  });
  if (error !== undefined || status !== 0) {
    throw new Error(`Git failed: ${error?.message ?? stderr.toString().trim()}`);
  }
  return stdout;
}

/** The entries of a list that Git separates with NUL characters. */
function gitList(
  cwd: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = process.env,
): Array<string> {
  return git(cwd, args, { env }).toString('utf8').split('\0').filter(Boolean);
}

interface StagedFile {
  /** The path from the root of the repository. */
  file: string;
  /** The Git object that has the content. */
  id: string;
}

/** `160000` is the mode of a submodule, which has no content in this repository. */
const SUBMODULE_MODE = '160000';

/** The files that the next commit adds or changes. */
function stagedFiles(cwd: string): Array<StagedFile> {
  // `git diff --cached` explains nothing outside a repository.
  git(cwd, ['rev-parse', '--git-dir']);
  // A hook in a linked worktree has a `GIT_DIR` and no root of the working
  // tree, so the paths are only right from the root of the repository.
  const entries = gitList(cwd, [
    '-c',
    'diff.relative=false',
    'diff',
    '--cached',
    '--raw',
    '--no-abbrev',
    '--no-renames',
    '--diff-filter=d',
    '-z',
  ]);
  const files: Array<StagedFile> = [];
  for (let index = 0; index < entries.length; index += 2) {
    // `:<old mode> <mode> <old id> <id> <status>`, then the path.
    const [, mode, , id] = entries[index].split(' ');
    // An unmerged file has no id. Git refuses a commit with one.
    if (mode !== SUBMODULE_MODE && /[^0]/.test(id)) {
      files.push({ file: entries[index + 1], id });
    }
  }
  return files;
}

const BATCH_SIZE = 100;

/** The staged text files, with the content in the index. */
function* readStagedFiles(cwd: string): Generator<TextFile> {
  const files = stagedFiles(cwd);
  for (let start = 0; start < files.length; start += BATCH_SIZE) {
    const batch = files.slice(start, start + BATCH_SIZE);
    const input = batch.map(({ id }) => `${id}\n`).join('');
    const output = git(cwd, ['cat-file', '--batch'], { input });
    let offset = 0;
    for (const { file } of batch) {
      // `<id> blob <size>`, a line break, the content, and a line break.
      const lineEnd = output.indexOf('\n', offset);
      const [, type, size] = output.subarray(offset, lineEnd).toString().split(' ');
      if (type !== 'blob') {
        throw new Error(`Git has no content for the staged file ${file}`);
      }
      const contentStart = lineEnd + 1;
      const content = output.subarray(contentStart, contentStart + Number(size));
      offset = contentStart + content.length + 1;
      const text = textOf(content);
      if (text !== undefined) {
        yield { file, content: text };
      }
    }
  }
}

/** The files below `directory` that Git tracks or would add. */
function filesOfGit(directory: string): ReadonlySet<string> {
  const names = gitList(
    directory,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    ignoreRulesEnv(),
  );
  return new Set(
    names
      .values()
      .map((name) => path.join(directory, name))
      // Not a deleted file, a symbolic link, whose text is a path, or a submodule.
      .filter((file) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()),
  );
}

const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);

/** The files below `directory`, without the data of Git and installed packages. */
function filesBelow(directory: string): Array<string> {
  let entries: Array<fs.Dirent>;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    // The scan cannot read this path as a file either, so the report names it.
    return [directory];
  }
  return entries.flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return SKIPPED_DIRECTORIES.has(entry.name) ? [] : filesBelow(file);
    }
    return entry.isFile() ? [file] : [];
  });
}

/** The paths that `target` names. A path can have glob characters, as in `[slug].ts`. */
function targetPaths(cwd: string, target: string): Array<string> {
  const exact = path.resolve(cwd, target);
  if (fs.existsSync(exact)) {
    return [exact];
  }
  const matches = fs.globSync(target, { cwd });
  if (matches.length === 0) {
    throw new Error(`No file or directory matches ${target}`);
  }
  return matches.map((match) => path.resolve(cwd, match));
}

/** The directories of `files`, and the ones above them. */
function directoriesOf(files: ReadonlySet<string>): ReadonlySet<string> {
  const directories = new Set<string>();
  for (const file of files) {
    let directory = path.dirname(file);
    while (!directories.has(directory)) {
      directories.add(directory);
      directory = path.dirname(directory);
    }
  }
  return directories;
}

/**
 * The files below `directory`, without the env files that stay on this machine:
 * they are the place of their values, and not a copy. `sources` has the files
 * that gave the scan its values. Git ignores the other ones, next to files that
 * it has. An env file in the output of a build is a copy: Git has no file there.
 */
function filesIn(directory: string, sources: ReadonlySet<string>): Array<string> {
  // Git runs in the target of a link, which can be outside the repository.
  const isInRepository = findGitRoot(fs.realpathSync(directory)) !== null;
  const ofGit = isInRepository ? filesOfGit(directory) : new Set<string>();
  const directories = directoriesOf(ofGit);
  return filesBelow(directory).filter((file) => {
    const name = path.basename(file);
    const isLocal = sources.has(file)
      ? name !== DOTENV_SCHEMA_FILE
      : ENV_FILE.test(name) && directories.has(path.dirname(file));
    return ofGit.has(file) || !isLocal;
  });
}

/** The files to scan, without `--staged`. */
function filesToScan(options: ScanOptions, sources: ReadonlySet<string>): ReadonlySet<string> {
  const { cwd, targets, includeIgnored } = options;
  if (targets.length === 0 && !includeIgnored && findGitRoot(cwd) !== null) {
    return filesOfGit(cwd);
  }
  const paths =
    targets.length === 0 ? [cwd] : targets.flatMap((target) => targetPaths(cwd, target));
  return new Set(
    paths.flatMap((file) =>
      fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ? filesIn(file, sources) : [file],
    ),
  );
}

/** The text files among `files`. The ones that cannot be read go to `unreadable`. */
function* readFiles(files: Iterable<string>, unreadable: Array<string>): Generator<TextFile> {
  for (const file of files) {
    let content: Buffer | undefined;
    try {
      content = readText(file);
    } catch {
      unreadable.push(file);
    }
    if (content !== undefined) {
      yield { file, content };
    }
  }
}

/** Whether a file of `varlock freeze`, which has every value, is not encrypted. */
function isPlaintextFrozenEnv({ file, content }: TextFile): boolean {
  const text = path.basename(file) === '.varlock-frozen-env' ? content.toString().trim() : '';
  return text !== '' && !text.startsWith('varlock:v1:');
}

/**
 * The items that only `localFiles` have. Each one is a secret, as for varlock.
 * An item of the schema that the graph leaves out, such as an `@internal` one,
 * does not count: it can be public.
 */
function undeclaredItems(
  graph: LoadedEnvGraph,
  localFiles: ReadonlyArray<LocalEnvFile>,
): LoadedEnvGraph['config'] {
  const schemas = readSchemas(loadedPaths(graph));
  const declared = new Set(schemas.flatMap(({ schema }) => itemNames(schema)));
  const items: LoadedEnvGraph['config'] = {};
  for (const name of localFiles.flatMap(({ variables }) => [...(variables?.keys() ?? [])])) {
    if (!declared.has(name)) {
      items[name] = { isSensitive: true };
    }
  }
  return items;
}

/** The secrets of `config` in `files` that the scan does not look for. */
function unknownSecrets(
  config: LoadedEnvGraph['config'],
  files: ReadonlyArray<LocalEnvFile>,
): Array<UnknownSecrets> {
  return files.flatMap(({ file, variables }): Array<UnknownSecrets> => {
    if (variables === undefined) {
      return [{ file, keys: undefined }];
    }
    const keys = Array.from(variables).flatMap(([key, value]) =>
      value === undefined && isSecret(config[key]) ? [key] : [],
    );
    return keys.length === 0 ? [] : [{ file, keys }];
  });
}

/**
 * Look for the values of the sensitive items in the files that `options` names:
 * those of `graph`, which has one environment, and those in the env files of
 * the others. Throws when it cannot list the files.
 */
export function scanProject(options: ScanOptions, graph: LoadedEnvGraph): ScanReport {
  const loaded = loadedPaths(graph);
  const directories = new Set(loaded.map((file) => path.dirname(file)));
  const localFiles = Array.from(directories, localEnvFiles).flat();
  const config = { ...undeclaredItems(graph, localFiles), ...graph.config };
  const items = sensitiveItems(
    config,
    localFiles.flatMap(({ variables }) => variables ?? []),
  );
  const report: ScanReport = {
    items,
    scanned: 0,
    leaks: [],
    frozen: [],
    unreadable: [],
    unknown: unknownSecrets(
      config,
      localFiles.filter(({ file }) => !loaded.includes(file)),
    ),
  };
  const sources = new Set([...loaded, ...localFiles.map(({ file }) => file)]);
  const files = options.staged
    ? readStagedFiles(options.cwd)
    : readFiles(filesToScan(options, sources), report.unreadable);
  for (const file of files) {
    report.scanned++;
    report.leaks.push(...findLeaks(file.file, file.content, items));
    if (isPlaintextFrozenEnv(file)) {
      report.frozen.push(file.file);
    }
  }
  return report;
}

/** Say which secrets in the env files of other environments the scan does not look for. */
function reportUnknownSecrets({ file, keys }: UnknownSecrets, cwd: string): void {
  const name = displayRelative(file, cwd);
  if (keys === undefined) {
    warnMsg(`The scan does not look for the values in ${name}, because it cannot read the file.`);
    return;
  }
  const environment = environmentOf(path.basename(file));
  const scan = environment === undefined ? '' : ` Scan with \`--env ${environment}\` too.`;
  noteMsg(
    `The scan does not look for ${keys.join(', ')} in ${name}, because varlock has to resolve the value.${scan}`,
  );
}

/** Say which secrets of `graph` the scan does not look for, and why. */
function reportSkippedItems(graph: LoadedEnvGraph, items: ReadonlyArray<SensitiveItem>): void {
  const searched = new Set(items.map(({ key }) => key));
  const skipped = Object.entries(graph.config).filter(
    ([key, item]) => isSecret(item) && !searched.has(key),
  );
  const errors = graph.errors?.configItems ?? {};
  const withoutValue = skipped.flatMap(([key, item]) => (item.value === undefined ? [key] : []));
  const unresolved = withoutValue.filter((key) => Object.hasOwn(errors, key));
  if (unresolved.length > 0) {
    warnMsg(
      `The scan does not look for ${unresolved.join(', ')}, because varlock could not resolve the value. Run \`vp dotenv check\` to see why.`,
    );
  }
  const empty = withoutValue.filter((key) => !Object.hasOwn(errors, key));
  if (empty.length > 0) {
    noteMsg(`The scan does not look for ${empty.join(', ')}: no value here.`);
  }
  const short = skipped.flatMap(([key, item]) => (item.value === undefined ? [] : [key]));
  if (short.length > 0) {
    noteMsg(
      `The scan does not look for ${short.join(', ')}: a short value, such as a port or \`false\`, also occurs by accident.`,
    );
  }
}

function count(amount: number, noun: string): string {
  return `${amount} ${noun}${amount === 1 ? '' : 's'}`;
}

/** Run `scanProject`, and print the result. Returns the exit code. */
export function reportScan(options: ScanOptions, graph: LoadedEnvGraph): number {
  const { cwd, staged } = options;
  let report: ScanReport;
  try {
    report = scanProject(options, graph);
  } catch (error) {
    errorMsg(errorMessage(error));
    return 1;
  }
  const { items, scanned, leaks, frozen, unreadable, unknown } = report;
  reportSkippedItems(graph, items);
  // Git gives the paths of staged files from the root of the repository.
  const displayPath = (file: string) => (staged ? file : displayRelative(file, cwd) || '.');
  for (const secrets of unknown) {
    reportUnknownSecrets(secrets, cwd);
  }
  if (unreadable.length > 0) {
    errorMsg(`The scan could not read ${unreadable.map(displayPath).join(', ')}.`);
  }
  if (frozen.length > 0) {
    errorMsg(
      `${frozen.map(displayPath).join(', ')} has every value in plaintext. Set \`_VARLOCK_ENV_KEY\` and run \`vp exec varlock freeze\` again to encrypt it.`,
    );
  }
  if (leaks.length > 0) {
    errorMsg(
      [
        'Found plaintext copies of sensitive values:',
        ...leakLines(leaks, displayPath, leaks.length),
        `Remove them, and replace each secret that was committed or published. If a value is not a secret, mark its item \`@public\` in ${DOTENV_SCHEMA_FILE}.`,
      ].join('\n'),
    );
  }
  if (frozen.length > 0 || leaks.length > 0 || unreadable.length > 0) {
    return 1;
  }
  if (items.length === 0) {
    warnMsg('The scan had no value to look for.');
  } else if (scanned > 0) {
    passMsg(
      `Found no plaintext copies of ${count(items.length, 'secret')} (scanned ${count(scanned, 'file')})`,
    );
  } else if (staged) {
    log('No staged text files to scan.');
  } else {
    warnMsg(
      'The scan found no text files. To scan files that Git ignores, name their directory, for example `vp dotenv scan dist`.',
    );
  }
  return 0;
}
