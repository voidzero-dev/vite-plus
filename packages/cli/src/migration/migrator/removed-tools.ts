import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Argument, ArrayExpression, Node } from '@oxc-project/types';
import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { globSync } from 'tinyglobby';
import type { YAMLMap } from 'yaml';
import { Document, isMap, isScalar, isSeq, parse as parseYaml, parseAllDocuments } from 'yaml';

import { listShellCommands } from '../../../binding/index.js';
import { findGitRoot } from '../../utils/git.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { isJsonObject } from '../../utils/json-value.ts';
import { displayRelative, getParentDirectories } from '../../utils/path.ts';
import { SCRIPT_EXTENSIONS } from '../../vpx-script.ts';
import { isString, memberName, objectProperty, parseSource, propertyName } from '../ast-utils.ts';
import { detectConfigs } from '../detector.ts';
import {
  collectInstallDependencyNames,
  findGitHookScripts,
  findHookToolConfigs,
  listProjectFiles,
  readPnpmWorkspaceOverrides,
  rewriteCoreScriptsObject,
  sourceTreeMatches,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import { isNode } from '../vitest-v5/ast.ts';
import { LOCKFILES } from './script-runner.ts';
import type { DependencyBag } from './shared.ts';
import {
  COMMAND_LAUNCHERS,
  infoMigration,
  readCommandRecords,
  readPackageJsonIfExists,
  safeRealpath,
  warnMigration,
} from './shared.ts';
import { readViteConfigTasks } from './static-ast.ts';
import { findConfigArgs, hasStagedConfigInViteConfig } from './vite-config.ts';

/** The fields of `package.json` with the commands of lint-staged and of hook tools. */
const COMMAND_FIELDS = ['lint-staged', 'nano-staged', 'simple-git-hooks', 'gitHooks', 'husky'];
/** Their config files. Each value in them is a command, whatever its key is. */
const COMMAND_CONFIG =
  /^\.?(?:lintstagedrc|lint-staged\.config|nanostagedrc|nano-staged|simple-git-hooks|huskyrc|husky\.config)(?:\.(?:[cm]?[jt]s|json|ya?ml))?$/;
const PACKAGE_FILE = /^package\.(?:json|ya?ml)$/;
/** File patterns that match more than `COMMAND_CONFIG` and `PACKAGE_FILE`. */
const COMMAND_FILES = ['*staged*', '*simple-git-hooks*', '*husky*', 'package.*'];
const STAGED_PROGRAM = /(?:^|[\\/])(?:lint|nano)-staged(?:@.*|\.\w+)?$/;

type Manifest = DependencyBag & {
  name?: string;
  scripts?: Record<string, string>;
};

/** The package.json of the root, which comes first, and of each workspace package. */
type Manifests = ReadonlyMap<string, Manifest | undefined>;

const REPLACEMENTS = {
  oxlint: 'vp lint',
  eslint: 'vp lint',
  oxfmt: 'vp fmt',
  prettier: 'vp fmt',
  tsdown: 'vp pack',
  tsup: 'vp pack',
  vitest: 'vp test',
};
const SCAN_OPTIONS = {
  extensions: new Set([...SCRIPT_EXTENSIONS, '.yml', '.yaml', '.sh']),
  fileNamePattern: /^\.lintstagedrc\.json$/,
  includeExtensionless: true,
  skipGitignoredDirs: true,
};
// Shipped code cannot rely on devDependencies, so a tool in it is another project's.
// In tests a command or path is often data, as in `expect(parse('npx eslint .'))`.
// Files such as `.cursorrules` are Markdown, and `.dockerignore` lists paths.
const SKIPPED_FILE =
  /^(?!\.github\/actions\/).*(?:(?:^|\/)(?:src|__\w+__|tests?|fixtures?)\/|\.(?:test|spec)\.\w+$)|(?:^|\/)(?:pnpm-lock\.yaml|\.\w+(?:ignore|rules))$/;
// A larger file is generated.
const MAX_FILE_LENGTH = 500_000;

const EXECUTORS = new Set(['npx', 'bunx', 'pnpx', 'vpx']);
const RUNNERS = new Set([...EXECUTORS, 'npm', 'pnpm', 'yarn', 'bun']);
// Programs that run the command in their arguments. `RUN` is a Dockerfile instruction.
const WRAPPERS = new Set(
  'caffeinate CMD command corepack cross-env cross-env-shell docker docker-compose dotenv ENTRYPOINT env exec find nice nohup RUN sudo time timeout xargs xvfb-run'.split(
    ' ',
  ),
);
// Programs that run commands given as quoted arguments.
const LAUNCHERS = new Map([
  ...COMMAND_LAUNCHERS,
  ['chokidar', (previous: string) => previous === '-c' || previous === '--command'] as const,
  ...['cross-env-shell', 'eval', 'run-p', 'run-s', 'start-server-and-test'].map(
    (name): [string, () => boolean] => [name, () => true],
  ),
]);
// Programs that `vpx` can replace.
const SCRIPT_TOOLS = new Set(['oxnode', 'ts-node', 'ts-node-esm', 'ts-node-transpile-only', 'tsx']);
// Programs whose arguments are a script and what it gets.
const RUNTIMES = new Set(['deno', 'node', 'zx', ...SCRIPT_TOOLS]);
// Programs that run a file in their arguments.
const SCRIPT_RUNNERS = new Set([
  ...RUNTIMES,
  ...WRAPPERS,
  ...LAUNCHERS.keys(),
  '.',
  'dash',
  'ksh',
  'source',
]);
// Other files are data, such as `README.md` and `/usr/bin/python3.12`.
const SCRIPT_FILE = /(?:^|\/)(?:[^./]+|[^/]+\.(?:[cm]?[jt]sx?|sh|bash|zsh))$/;
// Programs that only name a tool or remove its files.
const INERT = new Set(['echo', 'git', 'printf', 'rm']);

/** Where a command runs. */
interface Place {
  cwd: string;
  /** Whether a part of `cwd` is unknown, as after `cd "$DIR"`. */
  isGuess?: boolean;
  /** Where the programs of `node_modules/.bin` are, if not at `cwd`, as after `npx --prefix app`. */
  tools?: Place;
  /** Whether a program in `node_modules/.bin` runs by its name alone, as after `npx`. */
  hasBin?: boolean;
  /** Whether that program is from elsewhere, such as the environment that pre-commit creates. */
  hasOwnTools?: boolean;
  /** Whether strings are text for people, as in `console.log('npx eslint . failed')`. */
  isText?: boolean;
  /** Whether each string is a command, as in the config file of lint-staged. */
  isCommands?: boolean;
  /** Where the `root` of a Lefthook command starts, in the config file of Lefthook. */
  lefthookRoot?: string;
}

/** A file with the commands of Git hooks, and where they run. */
interface HookFile {
  file: string;
  place: Place;
}

/** A start of lint-staged without `--config`, which searches for its configs from `place`. */
interface StagedStart {
  place: Place;
  /** Whether each config has its commands run in `place`, as after `--cwd`. */
  isExplicit: boolean;
}

/** A run of a tool, with what decides which config files the tool finds. */
export interface ToolRun {
  tool: string;
  /** The file with the command. */
  file: string;
  /** The workspace packages that can have the tool. A tool from elsewhere has none. */
  packages: ReadonlyArray<string>;
  /** Where the command runs. */
  directory: string;
  args: ReadonlyArray<string>;
}

const isAssignment = (word: string) => /^\w+=/.test(word);

const isTool = (name: string) => Object.hasOwn(REPLACEMENTS, name);

/** The name in `/usr/bin/env`, `$BIN/eslint`, `npx.cmd`, or `eslint@9`. */
const programName = (word: string) =>
  word
    .replace(/^(?:\/(?:\S*\/)?bin|\$\{?\w+\}?)\//, '')
    .replace(/(?<=.)(?:@[^/]*|\.cmd|\.exe)$/, '');

/** Variables for the directory that a CI service checks the project out to. */
const CHECKOUT_VARIABLE =
  /^\$[{(]?(?:GITHUB_WORKSPACE|CI_PROJECT_DIR|Build\.SourcesDirectory)\b[})]?/;
const WORKING_DIRECTORY = /^\$(?:\{?PWD\b\}?|\(pwd\))/;
const GIT_ROOT_COMMAND = /^\$\(git rev-parse --show-toplevel\)/;
const SCRIPT_DIRECTORY =
  /\$\{0%\/\*\}|\$\(dirname (?:-- )?"?\$(?:0|\{?BASH_SOURCE(?:\[0\]\})?)"?\)/;
// `$(cd "$(dirname "$0")/.." && pwd)`, with the inner directory replaced
const CD_COMMAND = /^\$\(cd (?:-- )?"?([^$"]+)"? && pwd(?: -P)?\)/;
// Temporary directories, and where global packages and other programs are.
const OUTSIDE_DIRECTORY =
  /^(?:\$\{?RUNNER_TEMP\b|\$\(mktemp\b|\/(?:(?:var\/)?tmp|opt|usr\/(?:local\/)?lib)\b)/;

const isInside = (parent: string, dir: string) =>
  dir === parent || dir.startsWith(parent + path.sep);

/** Write the GitHub Actions expressions in shell text as variables. */
const expressionsToVariables = (text: string) =>
  text
    .replaceAll(/\$\{\{\s*github\.workspace\s*\}\}/g, '$GITHUB_WORKSPACE')
    .replaceAll(/\$\{\{\s*runner\.temp\s*\}\}/g, '$RUNNER_TEMP')
    .replaceAll(/\$\{\{.*?\}\}/g, '$x');

const DIRECTORY_KEYS = ['working-directory', 'working_directory', 'workingDirectory'];
// The YAML keys whose value is a command, in CI services, Lefthook, pre-commit, and Task.
const COMMAND_KEY = /^(?:bash|cmds?|entry(?:point)?|run|.*commands?|.*script)$/;

// Functions that run a command, such as `execSync` and the `$` of zx.
const RUNS_COMMAND = /^(?:\$|exec|run|spawn|sh(?:ell)?\b)/;
const DOCKERFILE_NAME =
  /(?:^|\.)(?:Docker|Container)file(?:[-_.](?!(?:.*\.)?(?:dockerignore|md)$)|$)/i;
// Docker accepts only comments and ARG before the first FROM, which tells a Dockerfile from notes.
const DOCKERFILE_START =
  /^\s*(?:ARG[ \t][^\n]*\n\s*)*FROM[ \t]+(?:--platform=\S+[ \t]+)?[^\s-]\S*(?:[ \t]+AS[ \t]+[a-z][\w.-]*)?[ \t]*\r?(?:\n|$)/i;
// Each line of these files has its own shell.
const LINE_SHELLS = /^(?:Dockerfile|Containerfile|(?:GNU)?[Mm]akefile|[Jj]ustfile)/;
const LEFTHOOK_CONFIG = /^\.?lefthook(?:-local)?\./;
// Only these hooks of pre-commit and prek use the programs on the `PATH`.
const SYSTEM_LANGUAGE = /^(?:script|system|unsupported(?:_script)?)$/;
const TOOL_NAME = new RegExp(Object.keys(REPLACEMENTS).join('|'));

/** Whether a property of the Vite config has no commands: the settings of a tool, or task names. */
function isWithoutCommands({ key, value }: Extract<Node, { type: 'Property' }>): boolean {
  const name = propertyName(key) ?? '';
  return (
    name === 'dependsOn' ||
    // A task can also have the name `lint`.
    (/^(?:lint|fmt)$/.test(name) &&
      value.type === 'ObjectExpression' &&
      !objectProperty(value, 'command'))
  );
}

/**
 * Whether a script ends with a program that runs the arguments it gets, such as `env -u DEBUG`.
 * `vp run build -- eslint` only passes the name to the task.
 */
function runsItsArguments(script: string): boolean {
  const words = listShellCommands(script).at(-1) ?? [];
  const [program = '', ...args] = words.slice(words.findIndex((word) => !isAssignment(word)));
  return (
    (WRAPPERS.has(programName(program)) || EXECUTORS.has(programName(program))) &&
    // Each word is an option or its value, so the command does not have a program yet.
    args.every((arg, index) => /^-|^\d|^\w+=/.test(arg) || /^-(?!-$)/.test(args[index - 1] ?? ''))
  );
}

/** The `package.json` scripts that a program other than a package manager runs. */
function scriptsIn(program: string, args: ReadonlyArray<string>): Array<string> {
  if (/^(?:run-[ps]|npm-run-all2?)$/.test(program)) {
    return args.filter((arg) => !arg.startsWith('-'));
  }
  if (program === 'concurrently') {
    return args.flatMap((arg) => /^(?:npm|pnpm|yarn|bun|node):(.+)$/.exec(arg)?.[1] ?? []);
  }
  return program === 'node' && args[0] === '--run' ? args.slice(1, 2) : [];
}

/** The `--cwd` in the arguments of lint-staged. */
function findStagedDirectory(args: ReadonlyArray<string>): string | undefined {
  const end = args.indexOf('--');
  const options = end < 0 ? args : args.slice(0, end);
  const index = options.findLastIndex((arg) => /^--cwd(?:=|$)/.test(arg));
  return index < 0 ? undefined : options[index].slice('--cwd='.length) || options[index + 1];
}

/** The text of a string, with `$x` for each part that is not literal. */
function textOf(node: Node | null | undefined): string | undefined {
  if (isString(node)) {
    return node.value;
  }
  return node?.type === 'TemplateLiteral'
    ? node.quasis.map(({ value }) => value.cooked ?? '').join('$x')
    : undefined;
}

const wordsOf = (nodes: ArrayExpression['elements'] | Array<Argument>) =>
  Array.from(nodes, (node) => textOf(node) ?? '$x');

/** The tools that the commands in a file run and install in the workspace. */
class ToolUses {
  readonly runs: Array<ToolRun> = [];
  readonly installed = new Set<string>();
  readonly stagedStarts: Array<StagedStart> = [];
  /** The local scripts and the selected configs that were read. */
  readonly loaded = new Set<string>();

  /** The local scripts that were read, with the directory that each one ran in. */
  private readonly scripts = new Set<string>();
  /** The `package.json` scripts that are being read. */
  private readonly running = new Set<string>();
  /** The file that is being read. */
  private file: string;

  /** With `followsScripts`, also read the local scripts that the commands in `source` run. */
  constructor(
    private readonly manifests: Manifests,
    private readonly root: string,
    readonly source: string,
    private readonly followsScripts: boolean,
  ) {
    this.file = source;
  }

  /** Enter a directory. After an unknown part, such as a variable, it is a guess. */
  private enter(place: Place, dir: string): Place {
    const { cwd, isGuess = false } = place;
    if (OUTSIDE_DIRECTORY.test(dir) && !isInside(this.root, dir)) {
      return { ...place, cwd: os.tmpdir(), isGuess: false };
    }
    const gitRoot = findGitRoot(this.root) ?? this.root;
    const target = dir
      .replace(CHECKOUT_VARIABLE, () => this.root)
      .replace(GIT_ROOT_COMMAND, () => gitRoot)
      .replace(WORKING_DIRECTORY, () => cwd);
    const [known] = target.split(/(?:^|[\\/])[^\\/]*[$*]/, 1);
    const next = path.resolve(cwd, known);
    // `~/repo` and `/app` are where CI and a container have this project.
    const isCheckout = /^~./.test(known) || (path.isAbsolute(known) && !isInside(gitRoot, next));
    // `cd "packages/$NAME"` and then `cd ../..`
    const isAbove = isGuess && isInside(this.root, cwd) && !isInside(this.root, next);
    return {
      ...place,
      cwd: isCheckout || isAbove ? this.root : next,
      isGuess: isGuess || isCheckout || known !== target,
    };
  }

  /**
   * The workspace packages that a command can run in, or none in another project. A project inside
   * the workspace can also run a `tool` that it does not have itself.
   */
  private packagesAt({ cwd, isGuess }: Place, tool?: string): Array<string> {
    // Nothing in the workspace is in a directory that a CI job creates, such as a second checkout.
    if (!isGuess && !fs.existsSync(cwd)) {
      return [];
    }
    // `cd "$ROOT/frontend"` in a repository without a package.json at its root
    if (isGuess && isInside(cwd, this.root)) {
      return [...this.manifests.keys()];
    }
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      if (this.manifests.has(dir)) {
        return isGuess ? [...this.manifests.keys()] : [dir];
      }
      const pkg = readPackageJsonIfExists(path.join(dir, 'package.json'));
      if (
        dir === path.dirname(dir) ||
        (pkg && !(tool && !collectInstallDependencyNames(pkg).has(tool)))
      ) {
        return [];
      }
    }
  }

  /** The packages that a name or path selects. A pattern can select any package. */
  private selectPackages(selector: string, cwd: string): Array<string> {
    const named = [...this.manifests].flatMap(([dir, pkg]) =>
      pkg?.name === selector || pkg?.name?.endsWith(`/${selector}`) ? [dir] : [],
    );
    if (named.length > 0) {
      return named;
    }
    const dir = path.resolve(cwd, selector);
    return this.manifests.has(dir) ? [dir] : [...this.manifests.keys()];
  }

  /** Record the tool that `place` has. The command itself can run in another directory. */
  private use(tool: string, place: Place, args: ReadonlyArray<string> = [], start = place): void {
    this.runs.push({
      tool,
      file: this.file,
      packages: place.hasOwnTools ? [] : this.packagesAt(place, tool),
      directory: start.isGuess ? this.root : start.cwd,
      args,
    });
  }

  /** Read a path such as `node_modules/.bin/eslint` or `node_modules/vitest/vitest.mjs`. */
  private readPath(word: string, place: Place, args?: ReadonlyArray<string>): void {
    const [, parent = '', bin, tool = bin] =
      /^(?:[^\s*]*=)?([^\s*]*?)(?:(?:node_modules[\\/]+)?\.bin[\\/]+([\w-]+)(?:\.cmd|\.exe)?|node_modules[\\/]+([\w-]+)[\\/](?:[^\s*]*\.[cm]?js|bin[\\/][\w-]+))$/.exec(
        // `$(cd "$(dirname "$0")" && pwd)/node_modules/.bin/eslint`
        word.replaceAll(/\$\((?:[^()]|\([^()]*\))*\)/g, '$x'),
      ) ?? [];
    if (tool) {
      this.use(tool, { ...this.enter(place, parent), hasOwnTools: false }, args, place);
    }
  }

  /** Find a local script that a command runs. */
  private findScript(word: string, { cwd }: Place): string {
    const gitRoot = findGitRoot(this.root) ?? this.root;
    const fileDir = path.dirname(this.file);
    const name = word
      .replace(GIT_ROOT_COMMAND, () => gitRoot)
      .replace(SCRIPT_DIRECTORY, () => fileDir)
      .replace(CD_COMMAND, '$1')
      .replace(WORKING_DIRECTORY, () => cwd);
    // `$ROOT/check.sh`, `$DIR/check.sh`, and `$(git rev-parse --git-path hooks)/check.sh`
    const [variable = ''] = /^\$(?:\{?\w+\}?|\((?:[^()]|\([^()]*\))*\))\//.exec(name) ?? [];
    const files = [cwd, gitRoot, fileDir].map((dir) =>
      path.resolve(dir, name.slice(variable.length)),
    );
    return (variable && files.find((file) => fs.existsSync(file))) || files[0];
  }

  /** Read a local script, or a config that a command or the config of a hook tool selects. */
  private readScript(file: string, place: Place): void {
    const caller = this.file;
    try {
      // A larger file is a program or generated.
      if (this.isNewScript(file, place) && fs.statSync(file).size <= MAX_FILE_LENGTH) {
        const content = fs.readFileSync(file, 'utf8');
        if (!content.includes('\0')) {
          this.file = file;
          this.loaded.add(file);
          this.readFile(file, content, place);
        }
      }
    } catch {
      // Most arguments are not a file, and a script that is not valid runs nothing.
    } finally {
      this.file = caller;
    }
  }

  /** Whether to read a script. One that starts itself in the same directory is read once. */
  private isNewScript(name: string, { cwd }: Place): boolean {
    const { size } = this.scripts;
    return (
      this.followsScripts && fs.existsSync(cwd) && this.scripts.add(`${cwd}\0${name}`).size > size
    );
  }

  /** Read shell text. A `cd` applies to the commands after it. */
  readShell(text: string, start: Place): void {
    let place = start;
    let previous = start;
    const outer: Array<Place> = [];
    const pushed: Array<Place> = [];
    for (const command of listShellCommands(text)) {
      const start = command.findIndex((word) => !isAssignment(word));
      // `BIN=node_modules/.bin/eslint`
      for (const assignment of start < 0 ? command : command.slice(0, start)) {
        this.readPath(assignment, place);
      }
      if (start < 0) {
        continue;
      }
      const words = command.slice(start);
      // Make runs `@npx eslint` without printing the command.
      const program = words[0].replace(/^[@-]+/, '');
      if (program === '(') {
        outer.push(place);
      } else if (program === ')') {
        place = outer.pop() ?? place;
      } else if (program === 'popd') {
        place = pushed.pop() ?? place;
      } else if (program === 'cd' || program === 'pushd') {
        const dir = words.slice(1).find((word) => !/^-./.test(word));
        if (program === 'pushd') {
          pushed.push(place);
        }
        const home = { ...place, cwd: os.homedir(), isGuess: false };
        const next = dir === '-' ? previous : dir ? this.enter(place, dir) : home;
        [place, previous] = [next, place];
      } else {
        this.readCommand([program, ...words.slice(1)], place);
      }
    }
  }

  readCommand([program, ...args]: ReadonlyArray<string>, place: Place): void {
    const name = programName(program);
    if (INERT.has(name)) {
      return;
    }
    if (RUNNERS.has(name)) {
      this.readRunner(name, args, place);
      return;
    }
    if (name === 'vp' && /^(?:exec|dlx)$/.test(args[0])) {
      this.readRunner('vpx', args.slice(1), place);
      return;
    }
    if (name === 'vp' && args[0] === 'run') {
      this.readRunner('vp', args, place);
      return;
    }
    if (place.hasBin && (isTool(name) || SCRIPT_TOOLS.has(name))) {
      this.use(name, place.tools ?? place, args, place);
      if (isTool(name)) {
        return;
      }
    }
    for (const script of scriptsIn(name, args)) {
      this.readRunner('npm', ['run', ...script.split(' ')], place);
    }
    const isCommand = LAUNCHERS.get(name);
    for (const [index, arg] of args.entries()) {
      // A single word in `run-s lint` is the name of a script.
      const isShell =
        /\s/.test(arg) || (isTool(arg) && (COMMAND_LAUNCHERS.has(name) || name === 'chokidar'));
      if (isShell && isCommand?.(args[index - 1] ?? '')) {
        this.readShell(arg, place);
      } else if (arg.includes('.bin')) {
        // A path is clear in any program, as in `tsc-watch --onSuccess "./node_modules/.bin/tsdown"`.
        for (const command of /\s/.test(arg) ? listShellCommands(arg) : []) {
          for (const [index, word] of command.entries()) {
            this.readPath(word, place, command.slice(index + 1));
          }
        }
      }
    }
    // The name of an image or of a file, as in `docker stop vitest` and `find . -name eslint`, runs
    // nothing. `command -v eslint` only searches for it.
    const canRunTool = (index: number) =>
      name === 'find'
        ? /^-(?:exec|ok)/.test(args[index - 1])
        : name === 'command'
          ? !args.slice(0, index).some((arg) => /^-\w*v/i.test(arg))
          : !name.startsWith('docker');
    // Behind `timeout 30` or `docker run --rm node`, look for the next program that is known here.
    const next = args.findIndex((arg, index) => {
      const names = [RUNNERS, WRAPPERS, LAUNCHERS, INERT];
      const program = programName(arg);
      const isKnown = names.some((known) => known.has(program));
      return WRAPPERS.has(name)
        ? isKnown ||
            (place.hasBin && (isTool(program) || SCRIPT_TOOLS.has(program)) && canRunTool(index))
        : LAUNCHERS.has(program) || (args[index - 1] === '--' && (isKnown || !RUNTIMES.has(name)));
    });
    const isWrapper = next >= 0;
    for (const [index, word] of [program, ...(isWrapper ? args.slice(0, next) : args)].entries()) {
      this.readPath(word, place, args.slice(index));
      // The shell finds a program without a slash on the `PATH`.
      const isScript = index === 0 ? word.includes('/') : SCRIPT_RUNNERS.has(name);
      if (isScript && SCRIPT_FILE.test(word) && !word.includes('node_modules')) {
        this.readScript(this.findScript(word, place), { ...place, isCommands: false });
      }
      if (STAGED_PROGRAM.test(word)) {
        // Its commands find the programs in `node_modules/.bin`, even if it is from elsewhere.
        const { cwd, isGuess, tools } = place;
        const start: Place = { cwd, isGuess, tools };
        const options = args.slice(index);
        // `--cwd` moves the commands and the search for configs, but not the path in `--config`.
        const dir = findStagedDirectory(options);
        const target = dir === undefined ? start : this.enter(start, dir);
        const configs = findConfigArgs(options);
        for (const { value } of configs) {
          this.readScript(this.findScript(value, start), { ...target, isCommands: true });
        }
        if (configs.length === 0) {
          this.stagedStarts.push({ place: target, isExplicit: dir !== undefined });
        }
      }
    }
    if (isWrapper) {
      this.readCommand(args.slice(next), place);
    }
  }

  /** Read the arguments of a package manager, or of an executor such as `npx`. */
  private readRunner(runner: string, args: ReadonlyArray<string>, start: Place): void {
    const isNpm = runner === 'npm' || runner === 'npx';
    const origin: Place = { ...start, hasBin: true, hasOwnTools: false, tools: undefined };
    let place = origin;
    const selectors: Array<string> = [];
    let isRecursive = false;
    const shellCommands: Array<string> = [];
    let isExec = EXECUTORS.has(runner);
    let isRun = false;
    const installed: Array<string> = [];
    let isInstall = false;
    let script: string | undefined;
    const words = args.values();
    // The options of the runner end at the script or program. After that, `-w` can mean `--write`.
    for (const word of words) {
      if (script !== undefined && word === '--') {
        break;
      }
      const [, option = word, inline] = /^(-[^=]*)=(.*)$/s.exec(word) ?? [];
      const value = () => inline ?? words.next().value ?? '';
      if (/^(?:-C|--cwd|--dir|--prefix)$/.test(option)) {
        place = this.enter(place, value());
      } else if (
        isNpm ? /^(?:-w|--workspace)$/.test(option) : /^(?:-F|--filter|workspace)$/.test(option)
      ) {
        selectors.push(value());
      } else if (/^(?:-r|--recursive|-ws|--workspaces|workspaces|foreach)$/.test(option)) {
        isRecursive = true;
      } else if (/^(?:-w|--workspace-root)$/.test(option)) {
        selectors.push(this.root);
      } else if ((isNpm || isExec) && /^(?:-c|--call|--shell-mode)$/.test(option)) {
        shellCommands.push(value());
      } else if (
        /^(?:-p|--(?:package|loglevel|registry|reporter|workspace-concurrency|include|exclude|from))$/.test(
          option,
        ) ||
        (runner === 'vp' && /^--(?:concurrency-limit|log|remote-cache)$/.test(option))
      ) {
        value();
      } else if (script !== undefined || option.startsWith('-') || /^\$\w+$/.test(option)) {
        continue;
      } else if (isInstall) {
        installed.push(programName(word));
      } else if (!isExec && !isRun && /^(?:add|install|i)$/.test(option)) {
        isInstall = true;
      } else if (!isExec && !isRun && /^(?:exec|x|dlx)$/.test(option)) {
        isExec = true;
      } else if (!isExec && !isRun && /^run(?:-script)?$/.test(option)) {
        isRun = true;
      } else {
        script = word;
        // `npm run format --workspace=app`
        if (runner !== 'npm' || isExec) {
          break;
        }
      }
    }
    // `vp run app#build`
    const [, project, task] = /^(.+)#(.+)$/.exec((runner === 'vp' && script) || '') ?? [];
    if (task) {
      selectors.push(project);
      script = task;
    }
    const selected =
      selectors.length > 0
        ? new Set(selectors.flatMap((selector) => this.selectPackages(selector, place.cwd)))
        : isRecursive && this.manifests.keys();
    // npm runs a program of the `--prefix` directory in the current one.
    const target = isNpm && isExec && place !== origin ? { ...origin, tools: place } : place;
    // Each selected package runs the command in its own directory. Another project has none of them.
    const places =
      selected && this.packagesAt(place, script).length > 0
        ? Array.from(selected, (cwd): Place => ({ ...origin, cwd, isGuess: false }))
        : [target];
    for (const command of shellCommands) {
      for (const place of places) {
        // This shell does not find the programs of the `--prefix` directory.
        this.readShell(command, { ...place, tools: undefined });
      }
    }
    if (script !== undefined) {
      const rest = [...words];
      // npm removes the first `--`, as in `npm exec eslint -- --fix`.
      const separator = args.indexOf('--') - (args.length - rest.length);
      if (runner === 'npm' && separator >= 0) {
        rest.splice(separator, 1);
      }
      this.readRunnerCommand([script, ...rest], places, { runner, isExec, isRun });
      return;
    }
    if (places.some((place) => this.packagesAt(place).length > 0)) {
      for (const tool of installed) {
        this.installed.add(tool);
      }
    }
  }

  private readRunnerCommand(
    [name, ...args]: Array<string>,
    places: ReadonlyArray<Place>,
    { runner, isExec, isRun }: { runner: string; isExec: boolean; isRun: boolean },
  ): void {
    const packages = places.flatMap((place) => this.packagesAt(place));
    // `pnpm eslint` and `yarn run eslint` run a script of that name first.
    const isShorthand =
      runner !== 'npm' &&
      !(isRun && /^(?:pnpm|vp)$/.test(runner)) &&
      !packages.some((dir) => this.manifests.get(dir)?.scripts?.[name] !== undefined);
    if (isExec || isShorthand) {
      for (const place of places) {
        this.readCommand([name, ...args], place);
      }
      return;
    }
    const forwarded = args.map((arg) => ` '${arg.replaceAll("'", '')}'`).join('');
    for (const cwd of packages) {
      const pkg = this.manifests.get(cwd);
      // The migration writes `oxfmt` in a script as `vp fmt`, but it does not change `npx oxfmt`.
      const scripts = pkg && (rewriteCoreScriptsObject(pkg, cwd) ?? pkg.scripts);
      const caller = this.file;
      this.file = path.join(cwd, 'package.json');
      // `run-s lint:*`
      const pattern = new RegExp(
        `^${name.replaceAll(/[^\w*]/g, String.raw`\$&`).replaceAll('*', '.*')}$`,
      );
      const names = Object.keys(scripts ?? {}).filter((key) => pattern.test(key));
      for (const key of names.flatMap((name) => [`pre${name}`, name, `post${name}`])) {
        const script =
          scripts?.[key] && (names.includes(key) ? scripts[key] + forwarded : scripts[key]);
        const id = `${cwd}\0${key}`;
        const isCommand =
          names.includes(key) && forwarded && runsItsArguments(scripts?.[key] ?? '');
        // A script can start itself with more arguments each time.
        if (
          script &&
          !this.running.has(id) &&
          (isCommand || (runner !== 'vp' && this.isNewScript(`${key} ${script}`, { cwd })))
        ) {
          this.running.add(id);
          this.readShell(script, { cwd, hasBin: true });
          this.running.delete(id);
        }
      }
      // `vp run` also runs the tasks in the Vite config.
      const { viteConfig } = runner === 'vp' && forwarded ? detectConfigs(cwd) : {};
      if (viteConfig) {
        const file = path.join(cwd, viteConfig);
        // The caller names the tool, but the tool is a dependency of the package with the task.
        this.file = path.dirname(caller) === cwd ? caller : file;
        for (const { name = '', command, cwd: dir } of readViteConfigTasks(file, cwd)) {
          const id = `${file}\0${name}`;
          if (pattern.test(name) && runsItsArguments(command) && !this.running.has(id)) {
            const start = dir === undefined ? '$x' : path.relative(safeRealpath(cwd), dir);
            this.running.add(id);
            this.readShell(command + forwarded, this.enter({ cwd, hasBin: true }, start));
            this.running.delete(id);
          }
        }
      }
      this.file = caller;
    }
  }

  /** Read a hook of pre-commit or prek. Without an `entry`, the `id` is the name of the program. */
  private readPreCommitHook(hook: YAMLMap, place: Place): void {
    const [[program, ...words] = ['']] = listShellCommands(
      String(hook.get('entry') ?? hook.get('id')),
    );
    const args = hook.get('args');
    const language = String(hook.get('language'));
    this.readCommand(
      [
        // The path of a script starts at the root of the repository.
        language.endsWith('script') ? `./${program}` : program,
        ...words,
        ...(isSeq(args) ? args.items.map((item) => String(isScalar(item) && item.value)) : []),
      ],
      { ...place, hasBin: true, hasOwnTools: !SYSTEM_LANGUAGE.test(language) },
    );
  }

  /**
   * Read the strings of a YAML file that are commands. As in GitHub Actions, a step runs in its
   * `working-directory`, or in the default of its job or workflow, and each path starts at the root.
   * The `root` of a Lefthook command, or of the group around it, does the same.
   */
  readYaml(node: unknown, place: Place, key: string): void {
    if (isMap(node)) {
      if (key === 'hooks' && node.has('id')) {
        this.readPreCommitHook(node, place);
        return;
      }
      const { lefthookRoot } = place;
      // Lefthook merges the files in `extends`, and runs the scripts in `source_dir`.
      const patterns = ['extends', 'source_dir', 'source_dir_local'].flatMap((name) => {
        const value = lefthookRoot === undefined ? undefined : node.get(name);
        const values = isSeq(value)
          ? value.items.map((item) => isScalar(item) && item.value)
          : [value];
        return values
          .filter((item) => typeof item === 'string')
          .map((item) => (name === 'extends' ? item : `${item}/*/*`));
      });
      for (const file of globSync(patterns, { cwd: lefthookRoot, absolute: true, dot: true })) {
        this.readScript(file, place);
      }
      const root = lefthookRoot === undefined ? undefined : node.get('root');
      if (lefthookRoot !== undefined && typeof root === 'string') {
        place = this.enter({ ...place, cwd: lefthookRoot, isGuess: false }, root);
      }
      const dir = [
        ...DIRECTORY_KEYS.map((name) => node.get(name)),
        node.getIn(['defaults', 'run', 'working-directory']),
      ].find((value) => typeof value === 'string');
      const inner =
        typeof dir === 'string'
          ? this.enter({ cwd: this.root }, expressionsToVariables(dir))
          : place;
      for (const { key: name, value } of node.items) {
        this.readYaml(value, inner, String(name));
      }
      return;
    }
    const items = isSeq(node) ? node.items : [node];
    if (place.isCommands || COMMAND_KEY.test(key)) {
      const words = items.flatMap((item) =>
        isScalar(item) ? [expressionsToVariables(String(item.value))] : [],
      );
      if (words.length > 0 && isSeq(node) && /^(?:command|entrypoint)$/.test(key)) {
        // `command: [npx, eslint, .]`
        this.readCommand(words, place);
      } else {
        // The commands in a list run one after another in the same shell.
        this.readShell(words.join('\n'), place);
      }
    }
    for (const item of items) {
      if (isMap(item) || isSeq(item)) {
        this.readYaml(item, place, key);
      }
    }
  }

  /**
   * Read the commands and paths in a script: each string, and arguments such as
   * `spawn('pnpm', ['exec', 'eslint'])` and `path.join('node_modules', '.bin', 'eslint')`.
   */
  readCode(file: string, code: string, start: Place): void {
    let program: Node;
    try {
      ({ program } = parseSource(file, code));
    } catch {
      // A CommonJS script can `return` at its top level.
      code = `() => {${code.replace(/^#!.*/, '')}\n}`;
      ({ program } = parseSource(file, code));
    }
    const nodes: Array<[Node, Place]> = [[program, start]];
    for (let item = nodes.pop(); item; item = nodes.pop()) {
      const [node, outer] = item;
      let place = outer;
      let read: Array<Node | null> = [];
      if ('source' in node) {
        // `import 'eslint'` runs nothing, but `./rules.mjs` can have the commands.
        read = /^[\w@]/.test(textOf(node.source) ?? '') ? [node.source] : [];
      } else if (node.type === 'Property') {
        if (place.isCommands && isWithoutCommands(node)) {
          continue;
        }
        read = [node.key];
      } else if (node.type === 'ObjectExpression') {
        const cwd = objectProperty(node, 'cwd');
        // A task in the Vite config
        if (cwd && place.isCommands && objectProperty(node, 'command')) {
          place = this.enter(place, textOf(cwd.value) ?? '$x');
        }
      } else if (node.type === 'CallExpression' || node.type === 'NewExpression') {
        const { callee, arguments: args } = node;
        const name = callee.type === 'Identifier' ? callee.name : (memberName(callee) ?? '');
        const object =
          callee.type === 'MemberExpression'
            ? code.slice(callee.object.start, callee.object.end)
            : '';
        const options = args.find((arg) => arg.type === 'ObjectExpression');
        const cwd = options && objectProperty(options, 'cwd');
        if (cwd) {
          place = this.enter(place, textOf(cwd.value) ?? '$x');
        }
        const [first, list] = args;
        if (RUNS_COMMAND.test(name)) {
          place = { ...place, isText: false };
        }
        if (/^(?:console|process\.std\w+)$/.test(object) || name.endsWith('Error')) {
          place = { ...place, isText: true };
        } else if (name === 'resolve' && /require|import\.meta/i.test(object)) {
          this.use(textOf(first)?.split('/')[0] ?? '', place);
        } else if (name === 'join' || name === 'resolve') {
          if (!place.isText) {
            this.readPath(wordsOf(args).join('/'), place);
          }
          read = args;
        } else if (list?.type === 'ArrayExpression') {
          const words = [textOf(first) ?? '$x', ...wordsOf(list.elements)];
          if (isTool(words[0])) {
            this.readCommand(words, place);
          } else {
            this.readWords(words, place);
          }
        } else if (first?.type === 'ArrayExpression' && RUNS_COMMAND.test(name)) {
          this.readWords(wordsOf(first.elements), place);
        } else if (RUNS_COMMAND.test(name)) {
          this.readText(textOf(first), place, true);
        }
      } else if (node.type === 'TaggedTemplateExpression') {
        this.readText(
          textOf(node.quasi),
          place,
          RUNS_COMMAND.test(code.slice(node.tag.start, node.tag.end).replace('Bun.', '')),
        );
      } else if (node.type === 'ArrayExpression') {
        const words = wordsOf(node.elements);
        // `['yarn', 'eslint']` is a list of names as often as a command.
        if (!place.isText && (!/^(?:bun|pnpm|yarn)$/.test(words[0]) || !isTool(words[1]))) {
          this.readWords(words, place);
        }
      } else if (node.type === 'BlockStatement') {
        place = { ...place, isText: false };
      } else {
        // In code, a relative path starts at the file as often as at the package.
        const text = textOf(node);
        this.readText(text, place, false);
        if (text?.startsWith('..') && !place.isText) {
          this.readPath(text, { cwd: path.dirname(file) });
        }
      }
      for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value]) {
          if (isNode(child) && !(read.includes(child) && textOf(child) !== undefined)) {
            nodes.push([child, place]);
          }
        }
      }
    }
  }

  /** Read a string in code. A text with several lines is often not a command. */
  private readText(text: string | undefined, place: Place, isExecuted: boolean): void {
    const isLong = !place.isCommands && text?.trim().includes('\n');
    if (!text || (!isExecuted && (place.isText || isLong))) {
      return;
    }
    // `import 'eslint'` and `{ name: 'eslint' }` do not run it. In lint-staged, each string runs.
    const isCommand = isExecuted || place.isCommands || text.trim().includes(' ');
    if (TOOL_NAME.test(text) || (isCommand && this.followsScripts)) {
      // A backtick is Markdown, as in "Error: `npx eslint .` failed".
      this.readShell(text.replaceAll('`', "'"), isCommand ? place : { ...place, hasBin: false });
    }
  }

  /** Read an array of arguments. The program can be a variable, as in `spawn(npm, ['exec', 'eslint'])`. */
  private readWords(words: Array<string>, place: Place): void {
    const [name = ''] = words;
    if (/^(?:exec|dlx)$/.test(name)) {
      this.readCommand(['npm', ...words], place);
    } else if (/^(?:-F|--filter)$/.test(name)) {
      this.readCommand(['pnpm', ...words], place);
    } else if ([RUNNERS, WRAPPERS, LAUNCHERS].some((names) => names.has(programName(name)))) {
      this.readCommand(words, place);
    }
  }

  readFile(file: string, content: string, place: Place): void {
    const extension = path.extname(file);
    const name = path.basename(file);
    if (PACKAGE_FILE.test(name)) {
      for (const command of [...readCommandFields(file, content).values()].flat()) {
        this.readShell(command, { ...place, hasBin: true });
      }
      return;
    }
    // A file in `extends` or behind `--config` can have any name.
    const isCommands = place.isCommands || COMMAND_CONFIG.test(name);
    const isLefthook = LEFTHOOK_CONFIG.test(name) || !!place.lefthookRoot;
    if (isCommands) {
      place = { ...place, hasBin: true, isCommands };
    } else if (isLefthook) {
      place = { ...place, lefthookRoot: place.cwd };
    }
    // Lefthook and prek read the same structure from each format.
    if (extension === '.toml' || (isLefthook && /^\.jsonc?$/.test(extension))) {
      const value: unknown = extension === '.toml' ? parseToml(content) : parseJsonc(content);
      this.readYaml(new Document(value).contents, place, '');
    } else if (
      // JSON is also YAML.
      /^\.ya?ml$/.test(extension) ||
      (isCommands && (extension === '.json' || extension === ''))
    ) {
      // The check for duplicate keys takes seconds in a large file.
      for (const document of parseAllDocuments(content, { uniqueKeys: false })) {
        this.readYaml(document.contents, place, '');
      }
    } else if (SCRIPT_EXTENSIONS.includes(extension)) {
      this.readCode(file, content, place);
    } else if (/^#!.*\b(?:node|bun|deno|tsx|zx)\b/.test(content)) {
      this.readCode(`${file}.ts`, content, place);
    } else if (LINE_SHELLS.test(name)) {
      const lines = content
        .replaceAll(/^[ \t]*#.*\n/gm, '')
        // `CMD ["npx", "eslint"]`
        .replaceAll(
          /^(\s*[A-Z]+\s*)\[(.*)\]\s*$/gm,
          (_, name: string, args: string) => `${name} ${args.replaceAll(',', ' ')}`,
        )
        .split(/(?<!\\)\n/);
      for (const line of lines) {
        this.readShell(line, place);
      }
    } else if (/^(?!#!)|^#!.*sh\b/.test(content)) {
      this.readShell(content, place);
    }
  }
}

/** The strings in a JSON value. */
const stringsIn = (value: JsonValue | undefined): Array<string> =>
  typeof value === 'object' && value !== null
    ? Object.values(value).flatMap(stringsIn)
    : [value].filter((item) => typeof item === 'string');

/** Read a file. One that cannot be read or parsed must not stop the migration. */
function readUses(
  manifests: Manifests,
  rootDir: string,
  file: string,
  read: (uses: ToolUses) => void,
  followsScripts = true,
): ToolUses {
  const uses = new ToolUses(manifests, rootDir, file, followsScripts);
  try {
    read(uses);
  } catch {
    // A tool cannot use a file with invalid syntax.
  }
  return uses;
}

/** The commands of lint-staged and of hook tools in a `package.json` or `package.yaml`. */
function readCommandFields(file: string, content: string): Map<string, Array<string>> {
  const pkg: unknown = file.endsWith('.json') ? parseJsonc(content) : parseYaml(content);
  return new Map(
    COMMAND_FIELDS.flatMap((field) =>
      isJsonObject(pkg) && pkg[field] ? [[field, stringsIn(pkg[field])]] : [],
    ),
  );
}

/**
 * Find the files with the commands of the current Git hooks. A hook tool such as Lefthook has them
 * in its config file. Git and the hook tools start each command at the root of the repository.
 */
export function findGitHookFiles(rootDir: string): Array<HookFile> {
  const cwd = findGitRoot(rootDir) ?? rootDir;
  const files = [
    ...findGitHookScripts(rootDir),
    ...findHookToolConfigs(cwd).map(({ file }) => path.join(cwd, file)),
  ];
  // A hook, its config, or `npx lefthook` can add `node_modules/.bin` to the `PATH`.
  return files.map((file) => ({ file, place: { cwd, hasBin: true } }));
}

/** Whether lint-staged or nano-staged reads a file that `COMMAND_FILES` matches. */
function isStagedConfig(file: string): boolean {
  const name = path.basename(file);
  if (!PACKAGE_FILE.test(name)) {
    return name.includes('staged') && COMMAND_CONFIG.test(name);
  }
  try {
    const fields = readCommandFields(file, fs.readFileSync(file, 'utf8'));
    return fields.has('lint-staged') || fields.has('nano-staged');
  } catch {
    return false;
  }
}

/**
 * The configs that lint-staged finds when it starts in a directory: each one below it, or else the
 * closest one above it.
 */
function findStagedConfigs(
  { cwd, isGuess }: Place,
  configs: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (isGuess) {
    return configs;
  }
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const found = configs.filter((file) =>
      dir === cwd ? isInside(dir, file) : path.dirname(file) === dir,
    );
    if (found.length > 0 || dir === path.dirname(dir)) {
      return found;
    }
  }
}

/** Read the commands of the current Git hooks, and of lint-staged, which the hooks start. */
function readHooks(projectPaths: ReadonlyArray<string>): Array<ToolUses> {
  const manifests = readManifests(projectPaths);
  const [rootDir] = projectPaths;
  const gitRoot = findGitRoot(rootDir) ?? rootDir;
  const read = ({ file, place }: HookFile) =>
    readUses(manifests, rootDir, file, (uses) => {
      uses.readFile(file, fs.readFileSync(file, 'utf8'), place);
    });
  const inPackages = [...new Set([gitRoot, ...projectPaths])]
    .flatMap((cwd) =>
      globSync(COMMAND_FILES, { cwd, dot: true, expandDirectories: false }).map((file) =>
        path.join(cwd, file),
      ),
    )
    .filter((file) =>
      [COMMAND_CONFIG, PACKAGE_FILE].some((names) => names.test(path.basename(file))),
    );
  const hooks = [
    ...findGitHookFiles(rootDir),
    ...inPackages.map((file) => ({ file, place: { cwd: path.dirname(file) } })),
  ].map(read);
  const starts = hooks.flatMap(({ stagedStarts }) => stagedStarts);
  if (starts.length === 0) {
    return hooks;
  }
  // lint-staged reads each config in the repository, even outside the workspace packages.
  const found = (listProjectFiles(gitRoot, COMMAND_FILES) ?? []).map((file) =>
    path.resolve(gitRoot, file),
  );
  const configs = [...new Set([...inPackages, ...found])].filter(isStagedConfig);
  return [
    ...hooks,
    ...starts.flatMap(({ place, isExplicit }) => {
      const found = findStagedConfigs(place, configs);
      // With a single config or `--cwd`, it runs the commands in its own directory.
      const isShared = isExplicit || found.length === 1;
      return found.map((file) =>
        read({ file, place: isShared ? place : { cwd: path.dirname(file) } }),
      );
    }),
  ];
}

/** The tools that the current Git hooks run, with the packages that each tool runs in. */
export function collectHookTools(
  projectPaths: ReadonlyArray<string>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const tools = new Map<string, Set<string>>();
  for (const { tool, packages } of collectHookToolRuns(projectPaths)) {
    tools.set(tool, new Set([...(tools.get(tool) ?? []), ...packages]));
  }
  return tools;
}

/** Each run of a tool in the current Git hooks. */
export const collectHookToolRuns = (projectPaths: ReadonlyArray<string>): Array<ToolRun> =>
  collectHookUses(projectPaths).runs;

/** Each run of a tool in the current Git hooks, and the local scripts and configs that they load. */
export function collectHookUses(projectPaths: ReadonlyArray<string>): {
  runs: Array<ToolRun>;
  loaded: ReadonlySet<string>;
} {
  const uses = readHooks(projectPaths);
  return {
    runs: uses.flatMap(({ runs }) => runs),
    loaded: new Set(uses.flatMap(({ loaded }) => Array.from(loaded))),
  };
}

interface RemainingRunOptions {
  /** The hook setup moves the lint-staged rules of the root to its Vite config. */
  movesStaged?: boolean;
  /** Set to `false` after the migration of the scripts, which can leave a command of its own. */
  rewritesScripts?: boolean;
}

const TSDOWN_CONFIG_ARG_RE =
  /(?<![\w@/.-])tsdown(?:\.cmd|\.exe)?\s(?:[^;&|]*?\s)?["']?(?:-c|--config)(?![\w-])/;

/**
 * Whether a command gives tsdown a config. Migration does not move such a command, so it also counts
 * behind a program that is not known here, as in `tsc-watch --onSuccess "tsdown -c umd.config.ts"`.
 */
function hasTsdownConfigArg(command: string): boolean {
  return (
    TSDOWN_CONFIG_ARG_RE.test(command) ||
    // Quotes can have a separator, as in `env-cmd tsdown --on-success "node a.js && node b.js" -c c.json`.
    listShellCommands(command).some((words) => {
      const index = words.findIndex((word) => /^tsdown(?:\.cmd|\.exe)?$/.test(word));
      return (
        (index >= 0 && findConfigArgs(words.slice(index + 1)).length > 0) ||
        words.some(
          (word) => /\s/.test(word) && word.length < command.length && hasTsdownConfigArg(word),
        )
      );
    })
  );
}

/**
 * Each run of one of the `tools` that the migration leaves in a `package.json` script, a
 * lint-staged rule, or a Vite config. It writes `oxlint` in a script as `vp lint`, but it does not
 * change `npx oxlint` or the `staged` block of a Vite config. See `collectKeptScriptTools` for the
 * scripts that keep `oxlint` because its config cannot merge. With `movesStaged`, the hook setup
 * moves the lint-staged rules of the root to its Vite config, so their runs have the name of that file.
 */
export function collectRemainingRuns(
  projectPaths: ReadonlyArray<string>,
  tools: ReadonlySet<string>,
  { movesStaged = false, rewritesScripts = true }: RemainingRunOptions = {},
): Array<ToolRun> {
  const manifests = readManifests(projectPaths);
  const [rootDir] = projectPaths;
  const runs: Array<ToolRun> = [];
  for (const [dir, pkg = {}] of manifests) {
    const place = { cwd: dir, hasBin: true };
    const collect = (file: string, read: (uses: ToolUses) => void) =>
      runs.push(...readUses(manifests, rootDir, file, read, false).runs);
    const viteConfig = path.join(dir, detectConfigs(dir).viteConfig ?? 'vite.config.ts');
    const moves = movesStaged && dir === rootDir && !hasStagedConfigInViteConfig(dir);
    for (const { file, field, record } of readCommandRecords(dir)) {
      const scripts = Object.fromEntries(stringsIn(record).entries());
      const updated =
        (rewritesScripts && rewriteCoreScriptsObject({ ...pkg, scripts }, dir)) || scripts;
      collect(moves && field !== 'scripts' ? viteConfig : file, (uses) => {
        for (const command of Object.values(updated)) {
          const known = uses.runs.length;
          uses.readShell(command, place);
          const isRead = uses.runs.slice(known).some(({ tool }) => tool === 'tsdown');
          if (!isRead && command.includes('tsdown') && hasTsdownConfigArg(command)) {
            uses.runs.push({ tool: 'tsdown', file, packages: [dir], directory: dir, args: [] });
          }
        }
      });
    }
    const content = fs.existsSync(viteConfig) ? fs.readFileSync(viteConfig, 'utf8') : '';
    if ([...tools].some((name) => content.includes(name))) {
      // A rule can be in a variable or a function, so each string counts as a command.
      collect(viteConfig, (uses) => {
        uses.readFile(viteConfig, content, { ...place, isCommands: true });
      });
    }
  }
  return runs.filter(({ tool }) => tools.has(tool));
}

export function createToolRunCheck(projectPaths: ReadonlyArray<string>, tool: string) {
  const manifests = readManifests(projectPaths);
  return (command: string, file: string): boolean => {
    if (!command.includes(tool)) {
      return false;
    }
    const place = { cwd: path.dirname(file), hasBin: true };
    const read = (uses: ToolUses) => uses.readShell(command, place);
    const { runs } = readUses(manifests, projectPaths[0], file, read, false);
    return runs.some((run) => run.tool === tool);
  };
}

const readManifests = (projectPaths: Iterable<string>): Manifests =>
  new Map(
    Array.from(projectPaths, (dir): [string, Manifest | undefined] => [
      dir,
      readPackageJsonIfExists(path.join(dir, 'package.json')),
    ]),
  );

/**
 * Warn about files that still use a tool this migration removed from the workspace.
 * `before` lists the dependencies of the root and each workspace package at the start.
 */
export function warnRemovedToolUses(
  before: ReadonlyMap<string, ReadonlySet<string>>,
  report: MigrationReport,
): void {
  const [rootDir = ''] = before.keys();
  const manifests = readManifests(before.keys());
  const had = new Set([...before.values()].flatMap((names) => Array.from(names)));
  const has = new Set(
    [...manifests.values()].flatMap((pkg) => Array.from(collectInstallDependencyNames(pkg))),
  );
  const removed = Object.entries(REPLACEMENTS)
    .filter(([tool]) => had.has(tool) && !has.has(tool))
    .map(([tool, replacement]) => ({ tool, replacement, files: new Set<string>() }));
  if (removed.length === 0) {
    return;
  }

  const isSkipped = (file: string) => SKIPPED_FILE.test(displayRelative(file, rootDir));
  function addFiles({ source, runs, installed }: ToolUses) {
    for (const { tool, files } of removed) {
      for (const run of runs) {
        // A file that installs the tool, as an end-to-end test does, runs its own copy.
        const isUsed = run.tool === tool && run.packages.length > 0 && !installed.has(tool);
        // A hook can start the tests.
        if (isUsed && (run.file === source || !isSkipped(run.file))) {
          files.add(displayRelative(run.file));
        }
      }
    }
  }
  // The search reads each script by itself.
  const collectUses = (file: string, read: (uses: ToolUses) => void) =>
    addFiles(readUses(manifests, rootDir, file, read, false));

  for (const [dir, pkg] of manifests) {
    collectUses(path.join(dir, 'package.json'), (uses) => {
      for (const command of stringsIn(pkg?.scripts)) {
        uses.readShell(command, { cwd: dir, hasBin: true });
      }
    });
    const readFile = (content: string, file: string) => {
      if (
        content.length <= MAX_FILE_LENGTH &&
        removed.some(({ tool }) => content.includes(tool)) &&
        !content.includes('\0') &&
        !isSkipped(file)
      ) {
        collectUses(file, (uses) => {
          uses.readFile(file, content, { cwd: dir });
        });
      }
      // Continue with the next file.
      return false;
    };
    sourceTreeMatches(dir, readFile, SCAN_OPTIONS);
  }
  for (const uses of readHooks([...manifests.keys()])) {
    addFiles(uses);
  }
  for (const { tool, replacement, files } of removed) {
    if (files.size > 0) {
      const names = [...files].toSorted().slice(0, 3).join(', ');
      const more = files.size > 3 ? ` and ${files.size - 3} more` : '';
      warnMigration(
        `Migration removed ${tool}, but these files still use it: ${names}${more}. Use \`${replacement}\` in them instead, or install ${tool} again.`,
        report,
      );
    }
  }
}

/** When the root pnpm-lock.yaml was last written, or undefined if it can't be read. */
export function pnpmLockfileMtime(rootDir: string): number | undefined {
  try {
    return fs.statSync(path.join(rootDir, 'pnpm-lock.yaml')).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * `pnpm install --frozen-lockfile` compares the overrides in the lockfile with pnpm-workspace.yaml,
 * so it now needs both files. List the Dockerfiles that name only the lockfile.
 */
export function noteDockerPnpmWorkspace(
  rootDir: string,
  before: { overrides: Record<string, string>; lockfileMtime?: number } | undefined,
  report: MigrationReport,
): void {
  if (!before || isDeepStrictEqual(before.overrides, readPnpmWorkspaceOverrides(rootDir) ?? {})) {
    return;
  }
  const lockfileMtime = pnpmLockfileMtime(rootDir);
  if (lockfileMtime === undefined || lockfileMtime === before.lockfileMtime) {
    return;
  }
  const isOtherProject = (dir: string) =>
    path.relative(rootDir, path.join(rootDir, dir)) !== '' &&
    [...LOCKFILES].some((name) => fs.existsSync(path.join(rootDir, dir, name)));
  const files = (listProjectFiles(rootDir, ['*']) ?? []).filter((file) => {
    if (
      !DOCKERFILE_NAME.test(path.basename(file)) ||
      getParentDirectories(path.dirname(file)).some(isOtherProject)
    ) {
      return false;
    }
    try {
      const text = fs
        .readFileSync(path.join(rootDir, file), 'utf8')
        .replaceAll(/^[ \t\uFEFF]*#.*$/gm, '');
      const lockfiles = [...text.matchAll(/(?<![\w./-])([\w./-]*\/)?pnpm-lock\.yaml(?![\w.-])/g)];
      return (
        DOCKERFILE_START.test(text.replaceAll(/\\[ \t]*\r?\n/g, '')) &&
        !text.includes('pnpm-workspace') &&
        lockfiles.some(([, dir]) => !isOtherProject(dir ?? ''))
      );
    } catch {
      return false;
    }
  });
  if (files.length) {
    infoMigration(
      `\`pnpm install --frozen-lockfile\` now needs \`pnpm-workspace.yaml\` next to \`pnpm-lock.yaml\`, and pnpm 10.6.2 or later. Check these files, which name only the lockfile: ${files
        .toSorted()
        .map((file) => JSON.stringify(file))
        .join(', ')}`,
      report,
    );
  }
}
