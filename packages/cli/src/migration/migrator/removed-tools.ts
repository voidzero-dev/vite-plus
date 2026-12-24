import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Argument, ArrayExpression, Node } from '@oxc-project/types';
import { isMap, isScalar, isSeq, parseAllDocuments } from 'yaml';

import { listShellCommands } from '../../../binding/index.js';
import type { JsonValue } from '../../utils/json-value.ts';
import { displayRelative } from '../../utils/path.ts';
import { SCRIPT_EXTENSIONS } from '../../vpx-script.ts';
import { isString, memberName, objectProperty, parseSource } from '../ast-utils.ts';
import { collectInstallDependencyNames, sourceTreeMatches } from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import { isNode } from '../vitest-v5/ast.ts';
import type { DependencyBag } from './shared.ts';
import { COMMAND_LAUNCHERS, readPackageJsonIfExists, warnMigration } from './shared.ts';

type Manifest = DependencyBag & {
  name?: string;
  scripts?: Record<string, string>;
  'lint-staged'?: JsonValue;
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
  includeExtensionless: true,
  skipGitignoredDirs: true,
};
// Shipped code cannot rely on devDependencies, so a tool in it is another project's.
// In tests a command or path is often data, as in `expect(parse('npx eslint .'))`.
const SKIPPED_FILE =
  /^(?!\.github\/actions\/).*(?:(?:^|\/)(?:src|__\w+__|tests?|fixtures?)\/|\.(?:test|spec)\.\w+$)|(?:^|\/)pnpm-lock\.yaml$/;
// A larger file is generated.
const MAX_FILE_LENGTH = 500_000;

const EXECUTORS = new Set(['npx', 'bunx', 'pnpx']);
const RUNNERS = new Set([...EXECUTORS, 'npm', 'pnpm', 'yarn', 'bun']);
// Programs that run the command in their arguments. `RUN` is a Dockerfile instruction.
const WRAPPERS = new Set(
  'CMD command corepack cross-env cross-env-shell docker docker-compose dotenv ENTRYPOINT env exec find nice nohup RUN sudo time timeout xargs xvfb-run'.split(
    ' ',
  ),
);
// Programs that run commands given as quoted arguments.
const LAUNCHERS = new Map([
  ...COMMAND_LAUNCHERS,
  ...['cross-env-shell', 'eval', 'run-p', 'run-s', 'start-server-and-test'].map(
    (name): [string, () => boolean] => [name, () => true],
  ),
]);
// Programs that only name a tool or remove its files.
const INERT = new Set(['echo', 'printf', 'rm']);

/** Where a command runs. */
interface Place {
  cwd: string;
  /** The directories of the packages that `pnpm --filter` selects, instead of the one of `cwd`. */
  packages?: Array<string>;
  /** Whether a program in `node_modules/.bin` runs by its name alone, as after `npx`. */
  hasBin?: boolean;
}

const isTool = (name: string) => Object.hasOwn(REPLACEMENTS, name);

/** The name in `/usr/bin/env`, `npx.cmd`, or `eslint@9`. */
const programName = (word: string) =>
  word.replace(/^(?:\/[\w/]*)?\/bin\//, '').replace(/(?<=.)(?:@[^/]*|\.cmd|\.exe)$/, '');

/** The directory that a path leads to, up to the first variable or pattern in it. */
function resolveDirectory(root: string, cwd: string, dir: string): string {
  const [known] = dir
    .replace(/^\$\{?GITHUB_WORKSPACE\b\}?/, () => root)
    .replace(/^(?:\$\{?RUNNER_TEMP\b\}?|\$\(mktemp\b[^)]*\))/, () => os.tmpdir())
    .split(/(?:^|[\\/])[^\\/]*[$*]/, 1);
  return path.resolve(cwd, known);
}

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
// Each line of these files has its own shell.
const LINE_SHELLS = /^(?:Dockerfile|Containerfile|(?:GNU)?[Mm]akefile|[Jj]ustfile)/;
const TOOL_NAME = new RegExp(Object.keys(REPLACEMENTS).join('|'));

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
  readonly used = new Set<string>();
  readonly installed = new Set<string>();

  constructor(
    private readonly manifests: Manifests,
    private readonly root: string,
  ) {}

  /** The workspace packages that a command runs in, or none in another project. */
  private packagesAt({ cwd, packages }: Place): Array<string> {
    // Nothing in the workspace is in a directory that a CI job creates, such as a second checkout.
    if (!fs.existsSync(cwd)) {
      return [];
    }
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      if (this.manifests.has(dir)) {
        return packages ?? [dir];
      }
      if (dir === path.dirname(dir) || fs.existsSync(path.join(dir, 'package.json'))) {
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

  private use(tool: string, place: Place): void {
    if (this.packagesAt(place).length > 0) {
      this.used.add(tool);
    }
  }

  /** Read a path such as `node_modules/.bin/eslint` or `node_modules/vitest/vitest.mjs`. */
  private readPath(word: string, place: Place): void {
    const [, parent = '', bin, tool = bin] =
      /^(?:[^\s*]*=)?([^\s*]*?)(?:(?:node_modules[\\/]+)?\.bin[\\/]+([\w-]+)(?:\.cmd|\.exe)?|node_modules[\\/]+([\w-]+)[\\/](?:[^\s*]*\.[cm]?js|bin[\\/][\w-]+))$/.exec(
        // `$(cd "$(dirname "$0")" && pwd)/node_modules/.bin/eslint`
        word.replaceAll(/\$\((?:[^()]|\([^()]*\))*\)/g, '$x'),
      ) ?? [];
    if (tool) {
      // An absolute path in a Dockerfile is a path in the image.
      const isInImage = path.isAbsolute(parent) && !parent.startsWith(this.root);
      const cwd = isInImage ? place.cwd : resolveDirectory(this.root, place.cwd, parent);
      this.use(tool, { cwd });
    }
  }

  /** Read shell text. A `cd` applies to the commands after it. */
  readShell(text: string, start: Place): void {
    let place = start;
    let previous = start;
    const outer: Array<Place> = [];
    const pushed: Array<Place> = [];
    for (const command of listShellCommands(text)) {
      // Without a program, the last assignment stays, as in `BIN=node_modules/.bin/eslint`.
      const words = command.slice(command.findIndex((word) => !/^\w+=/.test(word)));
      // Make runs `@npx eslint` without printing the command.
      const program = words[0].replace(/^[@-]+/, '');
      if (program === '(') {
        outer.push(place);
      } else if (program === ')') {
        place = outer.pop() ?? place;
      } else if (program === 'popd') {
        place = pushed.pop() ?? place;
      } else if (program === 'cd' || program === 'pushd') {
        const dir = words.slice(1).find((word) => !/^-./.test(word)) ?? os.homedir();
        if (program === 'pushd') {
          pushed.push(place);
        }
        const next =
          dir === '-'
            ? previous
            : { hasBin: place.hasBin, cwd: resolveDirectory(this.root, place.cwd, dir) };
        [place, previous] = [next, place];
      } else if (!words.some((word) => INERT.has(word))) {
        this.readCommand([program, ...words.slice(1)], place);
      }
    }
  }

  readCommand([program, ...args]: ReadonlyArray<string>, place: Place): void {
    const name = programName(program);
    if (RUNNERS.has(name)) {
      this.readRunner(name, args, place);
      return;
    }
    if (place.hasBin && isTool(name)) {
      this.use(name, place);
      return;
    }
    const isCommand = LAUNCHERS.get(name);
    for (const [index, arg] of args.entries()) {
      // `run-p eslint` and `concurrently npm:eslint` run package.json scripts.
      if (/\s/.test(arg) && isCommand?.(args[index - 1] ?? '')) {
        this.readShell(arg, place);
      }
    }
    // Behind `timeout 30` or `docker run --rm node`, look for the next program that is known here.
    const next = args.findIndex((arg, index) =>
      WRAPPERS.has(name)
        ? [RUNNERS, WRAPPERS, LAUNCHERS].some((names) => names.has(programName(arg))) ||
          (place.hasBin && isTool(programName(arg)))
        : LAUNCHERS.has(programName(arg)) || args[index - 1] === '--',
    );
    if (next >= 0) {
      this.readCommand(args.slice(next), place);
      return;
    }
    for (const word of [program, ...args]) {
      this.readPath(word, place);
    }
  }

  /** Read the arguments of a package manager, or of an executor such as `npx`. */
  private readRunner(runner: string, args: ReadonlyArray<string>, start: Place): void {
    const isNpm = runner === 'npm' || runner === 'npx';
    let place: Place = { ...start, hasBin: true };
    let isExec = EXECUTORS.has(runner);
    let isRun = false;
    const words = args.values();
    // The options of the runner end at the script or program. After that, `-w` can mean `--write`.
    for (const word of words) {
      const [, option = word, inline] = /^(-[^=]*)=(.*)$/s.exec(word) ?? [];
      const value = () => inline ?? words.next().value ?? '';
      if (/^(?:-C|--cwd|--dir|--prefix)$/.test(option)) {
        place = { hasBin: true, cwd: resolveDirectory(this.root, place.cwd, value()) };
      } else if (
        isNpm ? /^(?:-w|--workspace)$/.test(option) : /^(?:-F|--filter|workspace)$/.test(option)
      ) {
        place = { ...place, packages: this.selectPackages(value(), place.cwd) };
      } else if (/^(?:-r|--recursive|-ws|--workspaces|workspaces|foreach)$/.test(option)) {
        place = { ...place, packages: [...this.manifests.keys()] };
      } else if (/^(?:-w|--workspace-root)$/.test(option)) {
        place = { ...place, packages: [this.root] };
      } else if (isNpm && /^(?:-c|--call)$/.test(option)) {
        this.readShell(value(), place);
      } else if (/^(?:-p|--package|--loglevel|--registry|--reporter)$/.test(option)) {
        value();
      } else if (!isExec && /^(?:exec|x|dlx)$/.test(option)) {
        isExec = true;
      } else if (!isExec && option === 'run') {
        isRun = true;
      } else if (!option.startsWith('-')) {
        this.readRunnerCommand([word, ...words], place, { runner, isExec, isRun });
        return;
      }
    }
  }

  private readRunnerCommand(
    words: Array<string>,
    place: Place,
    { runner, isExec, isRun }: { runner: string; isExec: boolean; isRun: boolean },
  ): void {
    const packages = this.packagesAt(place);
    if (!isExec && !isRun && /^(?:add|install|i)$/.test(words[0]) && packages.length > 0) {
      for (const word of words) {
        this.installed.add(programName(word));
      }
      return;
    }
    // `pnpm eslint` and `yarn run eslint` run a script of that name first.
    const isShorthand =
      runner !== 'npm' &&
      !(isRun && runner === 'pnpm') &&
      !packages.some((dir) => this.manifests.get(dir)?.scripts?.[words[0]] !== undefined);
    if (isExec || isShorthand) {
      this.readCommand(words, place);
    }
  }

  /**
   * Read the strings of a YAML file that are commands. As in GitHub Actions, a step runs in its
   * `working-directory`, or in the default of its job or workflow, and each path starts at the root.
   */
  readYaml(node: unknown, place: Place, key = ''): void {
    if (isMap(node)) {
      const dir = [
        ...DIRECTORY_KEYS.map((name) => node.get(name)),
        node.getIn(['defaults', 'run', 'working-directory']),
      ].find((value) => typeof value === 'string');
      const inner =
        typeof dir === 'string'
          ? { cwd: resolveDirectory(this.root, this.root, expressionsToVariables(dir)) }
          : place;
      for (const { key: name, value } of node.items) {
        this.readYaml(value, inner, String(name));
      }
      return;
    }
    const items = isSeq(node) ? node.items : [node];
    if (COMMAND_KEY.test(key)) {
      const words = items.flatMap((item) =>
        isScalar(item) ? [expressionsToVariables(String(item.value))] : [],
      );
      if (RUNNERS.has(words[0]) && !words.some((word) => /\s/.test(word))) {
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
    const nodes: Array<[Node, Place]> = [[parseSource(file, code).program, start]];
    for (let item = nodes.pop(); item; item = nodes.pop()) {
      const [node, outer] = item;
      let place = outer;
      let read: Array<Node | null> = [];
      if (node.type === 'CallExpression' || node.type === 'NewExpression') {
        const { callee, arguments: args } = node;
        const name = callee.type === 'Identifier' ? callee.name : (memberName(callee) ?? '');
        const object =
          callee.type === 'MemberExpression'
            ? code.slice(callee.object.start, callee.object.end)
            : '';
        const options = args.find((arg) => arg.type === 'ObjectExpression');
        const cwd = options && objectProperty(options, 'cwd');
        if (cwd) {
          place = { cwd: resolveDirectory(this.root, place.cwd, textOf(cwd.value) ?? '$x') };
        }
        const [first, list] = args;
        if (object === 'console') {
          read = args;
        } else if (name === 'resolve' && /require|import\.meta/i.test(object)) {
          this.use(textOf(first)?.split('/')[0] ?? '', place);
        } else if (name === 'join' || name === 'resolve') {
          this.readPath(wordsOf(args).join('/'), place);
          read = args;
        } else if (list?.type === 'ArrayExpression') {
          this.readWords([textOf(first) ?? '$x', ...wordsOf(list.elements)], place);
        } else if (RUNS_COMMAND.test(name)) {
          this.readText(textOf(first), place, true);
        }
      } else if (node.type === 'TaggedTemplateExpression') {
        this.readText(
          textOf(node.quasi),
          place,
          RUNS_COMMAND.test(code.slice(node.tag.start, node.tag.end)),
        );
      } else if (node.type === 'ArrayExpression') {
        this.readWords(wordsOf(node.elements), place);
      } else {
        // In code, a relative path starts at the file as often as at the package.
        const text = textOf(node);
        this.readText(text, place, false);
        if (text?.startsWith('..')) {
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

  /** Read a string in code. A text with several lines is only a command where it is executed. */
  private readText(text: string | undefined, place: Place, isExecuted: boolean): void {
    if (text && TOOL_NAME.test(text) && (isExecuted || !text.trim().includes('\n'))) {
      // A backtick is Markdown, as in "Error: `npx eslint .` failed".
      this.readShell(text.replaceAll('`', "'"), place);
    }
  }

  /** Read an array of arguments. The program can be a variable, as in `spawn(npm, ['exec', 'eslint'])`. */
  private readWords(words: Array<string>, place: Place): void {
    const [name = ''] = words;
    if (/^(?:exec|dlx)$/.test(name)) {
      this.readCommand(['npm', ...words], place);
    } else if ([RUNNERS, WRAPPERS, LAUNCHERS].some((names) => names.has(programName(name)))) {
      this.readCommand(words, place);
    }
  }

  readFile(file: string, content: string, place: Place): void {
    const extension = path.extname(file);
    if (/^\.ya?ml$/.test(extension)) {
      // The check for duplicate keys takes seconds in a large file.
      for (const document of parseAllDocuments(content, { uniqueKeys: false })) {
        this.readYaml(document.contents, place);
      }
    } else if (SCRIPT_EXTENSIONS.includes(extension)) {
      this.readCode(file, content, place);
    } else if (/^#!.*\b(?:node|bun|deno|tsx)\b/.test(content)) {
      this.readCode(`${file}.js`, content, place);
    } else if (LINE_SHELLS.test(path.basename(file))) {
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

/** The strings in a JSON value, such as the commands of lint-staged. */
const stringsIn = (value: JsonValue | undefined): Array<string> =>
  typeof value === 'object' && value !== null
    ? Object.values(value).flatMap(stringsIn)
    : [value].filter((item) => typeof item === 'string');

/**
 * Warn about files that still use a tool this migration removed from the workspace.
 * `before` lists the dependencies of the root and each workspace package at the start.
 */
export function warnRemovedToolUses(
  before: ReadonlyMap<string, ReadonlySet<string>>,
  report: MigrationReport,
): void {
  const [rootDir = ''] = before.keys();
  const manifests = new Map(
    Array.from(before.keys(), (dir): [string, Manifest | undefined] => [
      dir,
      readPackageJsonIfExists(path.join(dir, 'package.json')),
    ]),
  );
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

  function collectUses(file: string, read: (uses: ToolUses) => void) {
    const uses = new ToolUses(manifests, rootDir);
    read(uses);
    for (const { tool, files } of removed) {
      // A file that installs the tool, as an end-to-end test does, runs its own copy.
      if (uses.used.has(tool) && !uses.installed.has(tool)) {
        files.add(displayRelative(file));
      }
    }
  }

  for (const [dir, pkg] of manifests) {
    collectUses(path.join(dir, 'package.json'), (uses) => {
      for (const script of stringsIn(pkg?.scripts)) {
        uses.readShell(script, { cwd: dir });
      }
      for (const command of stringsIn(pkg?.['lint-staged'])) {
        uses.readShell(command, { cwd: dir, hasBin: true });
      }
    });
    const readFile = (content: string, file: string) => {
      if (
        content.length <= MAX_FILE_LENGTH &&
        removed.some(({ tool }) => content.includes(tool)) &&
        !content.includes('\0') &&
        !SKIPPED_FILE.test(displayRelative(file, rootDir))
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
