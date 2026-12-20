// Turns a `staged` config (lint-staged 17 shapes) into rules for the native engine, and runs the
// parts that need JavaScript: command functions and `{ title, task }` objects.
//
// Rules without functions are fully resolved here, so the engine matches files and spawns
// commands without calling back. For a rule with functions, the engine asks `resolveRule`
// once it knows the matched files, before it backs up and hides unstaged changes, which is
// when lint-staged evaluates them too.

import { format, inspect } from 'node:util';

/** One action of a step, as the native engine receives it. */
export interface StagedAction {
  /** A command. The engine appends the matched files unless `appendFiles` is false. */
  command?: string;
  appendFiles?: boolean;
  /** A `{ title, task }` object, run through `runTask`. */
  taskId?: number;
  title?: string;
}

export interface StagedRule {
  pattern: string;
  /** Steps run in order; the actions of one step run in parallel. Empty for dynamic rules. */
  steps: Array<Array<StagedAction>>;
  /** The rule contains functions, so the engine calls `resolveRule` for its steps. */
  dynamic: boolean;
}

export interface StagedTaskResult {
  success: boolean;
  output: string;
}

/** An invalid `staged` config. The message is ready to print. */
export class StagedConfigError extends Error {}

/** What a command function may return. `isSequentialTasks` checks the shape at runtime. */
type CommandFunctionResult = string | ReadonlyArray<string | ReadonlyArray<string>>;

type CommandFunction = (
  files: ReadonlyArray<string>,
) => CommandFunctionResult | Promise<CommandFunctionResult>;

interface TaskObject {
  title: string;
  task: (
    files: ReadonlyArray<string>,
    context: { log: (...args: ReadonlyArray<unknown>) => void },
  ) => void | Promise<void>;
}

function isCommandFunction(value: unknown): value is CommandFunction {
  return typeof value === 'function';
}

function isTaskObject(value: unknown): value is TaskObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A string or function, or an array of them with at most one nested array, whose
 * commands run in parallel. Function results may not contain functions.
 */
function isSequentialTasks(commands: unknown, depth = 0, allowFunctions = true): boolean {
  if (Array.isArray(commands)) {
    return (
      depth < 2 &&
      commands.every((command) => isSequentialTasks(command, depth + 1, allowFunctions))
    );
  }
  return typeof commands === 'string' || (allowFunctions && typeof commands === 'function');
}

function containsFunction(value: unknown): boolean {
  return Array.isArray(value) ? value.some(containsFunction) : typeof value === 'function';
}

function configurationError(name: string, help: string, value: unknown): string {
  return `✖ Validation Error:\n\n  Invalid value for '${name}': ${inspect(value)}\n\n  ${help}`;
}

// Brace expansions with a single value, such as `*.{js}`, match nothing in picomatch. Like
// lint-staged, rewrite them and warn: `*.{js}` → `*.js`, `*.{{js,ts}}` → `*.{js,ts}`.
// Escaped braces, `${`, and escaped commas stay literal.
const INCORRECT_BRACES = /(?<![\\$])(\{)(?:(?!(?<!\\),|\.\.|\{|\}).)*?(?<!\\)(\})/g;
const DOUBLE_BRACES = /\{\{[^}{]*\}\}/;

function fixBraces(pattern: string): string {
  let output = pattern;
  for (let match = INCORRECT_BRACES.exec(output); match; match = INCORRECT_BRACES.exec(output)) {
    output = output.replace(match[0], match[0].replace('{', '').replace('}', ''));
    INCORRECT_BRACES.lastIndex = 0;
  }
  const double = DOUBLE_BRACES.exec(output)?.[0];
  if (double) {
    output = output.replace(double, double.replace('{{', '{').replace('}}', '}'));
  }
  return output;
}

type Prepared = StagedAction | Array<Prepared>;

const NESTING_HELP =
  'Commands must be strings, with at most one nested array inside the sequential task list. Function results must preserve this nesting limit.';

export class StagedRules {
  readonly rules: Array<StagedRule> = [];
  /** Warnings to print before running, such as rewritten brace patterns. */
  readonly warnings: Array<string> = [];
  private readonly values: Array<unknown> = [];
  private readonly tasks: Array<TaskObject> = [];

  /** `config` is a `StagedConfig` from user JavaScript, so its shape is checked here. */
  constructor(config: unknown) {
    // A top-level function receives every staged file.
    const entries: Array<[string, unknown]> =
      typeof config === 'function'
        ? [['*', config]]
        : config && typeof config === 'object'
          ? Object.entries(config)
          : [];
    if (typeof config !== 'function' && (!config || typeof config !== 'object')) {
      throw new StagedConfigError(
        configurationError('staged', 'The config must be an object or a function.', config),
      );
    }
    if (entries.length === 0) {
      throw new StagedConfigError('✖ The staged config should not be empty.');
    }

    const errors: Array<string> = [];
    let usesGitAdd = false;
    for (const [pattern, value] of entries) {
      if (Array.isArray(value)) {
        if (!isSequentialTasks(value)) {
          errors.push(
            configurationError(
              pattern,
              'Should be an array of strings or functions, or single-level nested array or strings of functions.',
              value,
            ),
          );
          continue;
        }
      } else if (isTaskObject(value)) {
        if (typeof value.title !== 'string' || typeof value.task !== 'function') {
          errors.push(
            configurationError(
              pattern,
              'Function task should contain `title` and `task` fields, where `title` should be a string and `task` should be a function.',
              value,
            ),
          );
          continue;
        }
      } else if (typeof value !== 'string' && typeof value !== 'function') {
        errors.push(
          configurationError(
            pattern,
            'Should be a string, a function, an object or an array of strings and functions.',
            value,
          ),
        );
        continue;
      }

      const fixedPattern = fixBraces(pattern);
      if (fixedPattern !== pattern) {
        this.warnings.push(
          `⚠ Detected incorrect braces with only single value: \`${pattern}\`. Reformatted as: \`${fixedPattern}\`\n`,
        );
      }
      this.values.push(value);
      const rule = this.toRule(fixedPattern, value);
      this.rules.push(rule);
      if (rule.steps.some((step) => step.some((action) => action.command?.includes('git add')))) {
        usesGitAdd = true;
      }
    }
    if (errors.length > 0) {
      throw new StagedConfigError(errors.join('\n\n'));
    }
    if (usesGitAdd) {
      this.warnings.push(
        '⚠ Some of your tasks use `git add` command. Please remove it from the config since all modifications made by tasks will be automatically added to the git commit index.\n',
      );
    }
  }

  private toRule(pattern: string, value: unknown): StagedRule {
    if (containsFunction(value)) {
      return { pattern, steps: [], dynamic: true };
    }
    if (isTaskObject(value)) {
      this.tasks.push(value);
      return {
        pattern,
        steps: [[{ taskId: this.tasks.length - 1, title: value.title }]],
        dynamic: false,
      };
    }
    const entries: Array<unknown> = Array.isArray(value) ? value : [value];
    const steps = entries.map((entry) =>
      (Array.isArray(entry) ? entry : [entry]).map((command) => ({ command: String(command) })),
    );
    return { pattern, steps, dynamic: false };
  }

  /**
   * Evaluate the functions of rule `index` for its matched `files` and return its steps.
   * Mirrors lint-staged's `chunkFilesForCommand`: a function receives the files and returns
   * complete commands; when one of its commands is longer than `maxArgLength`, the function
   * runs again for each half of the files. The engine chunks the files it appends to plain
   * commands itself.
   */
  async resolveRule(
    index: number,
    files: ReadonlyArray<string>,
    maxArgLength: number,
  ): Promise<Array<Array<StagedAction>>> {
    let prepared: Array<Prepared>;
    try {
      prepared = await prepare(this.values[index], [...files], maxArgLength);
    } catch (error) {
      if (error instanceof StagedConfigError) {
        throw error;
      }
      throw new StagedConfigError(
        `✖ The function for '${this.rules[index].pattern}' failed:\n\n${inspect(error)}`,
      );
    }
    // Each top-level entry is a step: a single action, or an array that runs in parallel.
    return prepared.flatMap((entry) => (Array.isArray(entry) ? entry : [entry])).map(actionsOf);
  }

  /** Run `{ title, task }` object `id` and collect what it logs. */
  async runTask(id: number, files: ReadonlyArray<string>): Promise<StagedTaskResult> {
    const output: Array<string> = [];
    const log = (...args: ReadonlyArray<unknown>) => {
      output.push(format(...args));
    };
    try {
      await this.tasks[id].task([...files], { log });
      return { success: true, output: output.join('\n').trimEnd() };
    } catch (error) {
      log('\n%O', error);
      return { success: false, output: output.join('\n').trimEnd() };
    }
  }
}

function actionsOf(entry: Prepared): Array<StagedAction> {
  return Array.isArray(entry) ? entry.flatMap(actionsOf) : [entry];
}

async function prepare(
  commands: unknown,
  files: Array<string>,
  maxArgLength: number,
  depth = 0,
): Promise<Array<Prepared>> {
  const isFunction = isCommandFunction(commands);
  const resolved: unknown = isFunction ? await commands([...files]) : commands;
  if (!isSequentialTasks(resolved, depth, !isFunction)) {
    throw new StagedConfigError(
      configurationError(isFunction ? '[Function]' : '[Commands]', NESTING_HELP, resolved),
    );
  }
  if (Array.isArray(commands)) {
    const children = await Promise.all(
      commands.map((command) => prepare(command, files, maxArgLength, depth + 1)),
    );
    return [children.flat()];
  }

  const toAction = (command: unknown): Prepared =>
    Array.isArray(command)
      ? command.map(toAction)
      : { command: String(command), appendFiles: !isFunction };
  const prepared = toAction(resolved);
  const fits = (entry: Prepared): boolean =>
    Array.isArray(entry) ? entry.every(fits) : (entry.command?.length ?? 0) <= maxArgLength;
  if (!isFunction || files.length <= 1 || fits(prepared)) {
    return [prepared];
  }
  const middle = Math.ceil(files.length / 2);
  const halves = await Promise.all([
    prepare(commands, files.slice(0, middle), maxArgLength, depth),
    prepare(commands, files.slice(middle), maxArgLength, depth),
  ]);
  return halves.flat();
}
