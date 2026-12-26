/**
 * The `staged` config in `vite.config.ts`. It accepts the same shapes as a lint-staged 17
 * configuration, so configs that `vp migrate` imports keep working.
 */

/**
 * A command to spawn. The matched files are appended as arguments.
 *
 * @example "vp check --fix"
 */
type SpawnedTask = string;

/**
 * A function that receives the matched files and returns the complete commands to spawn,
 * including any file names. It may be async. An array runs its commands in order; a nested
 * array runs its commands in parallel.
 *
 * @example (files) => `tsc --noEmit ${files.join(' ')}`
 * @example () => [['tsc', 'vitest']]
 */
type GenerateTask<Result = string | Array<string | Array<string>>> = (
  files: ReadonlyArray<string>,
) => Result | Promise<Result>;

/** Commands that run in parallel. */
type ParallelTasks = Array<SpawnedTask | GenerateTask<string>>;

/** Commands that run in order. A nested array runs its commands in parallel. */
type SequentialTasks = Array<SpawnedTask | GenerateTask<string | Array<string>> | ParallelTasks>;

interface TaskFunctionContext {
  /**
   * Record task output, formatted with Node.js `util.format()`. It is shown when the task
   * fails, or always with `--verbose`.
   */
  log: (format: unknown, ...param: Array<unknown>) => void;
}

/** A JavaScript task that runs in-process with the matched files. */
interface TaskFunction {
  title: string;
  task: (filepaths: ReadonlyArray<string>, context: TaskFunctionContext) => void | Promise<void>;
}

export type StagedConfig =
  | Record<string, SpawnedTask | TaskFunction | GenerateTask | SequentialTasks>
  | GenerateTask;
