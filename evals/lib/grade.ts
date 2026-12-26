import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { JsonObject } from '../../packages/cli/src/utils/json-value.ts';
import { parseJsonObject } from '../../packages/cli/src/utils/json-value.ts';
import { runCommand } from './process.ts';

export interface CheckResult {
  name: string;
  status: 'pass' | 'fail';
  durationMs?: number;
  error?: string;
}

export interface GradeResult {
  passed: boolean;
  checks: Array<CheckResult>;
  /** Why the grader could not run. The trial is then invalid, not failed. */
  infraError?: string;
}

// One line of the JSON reporter's output (json-reporter.ts).
function toCheckResult(line: JsonObject): CheckResult {
  const { name, status, durationMs, error } = line;
  if (typeof name !== 'string' || (status !== 'pass' && status !== 'fail')) {
    throw new TypeError(`Unexpected check result: ${JSON.stringify(line)}`);
  }
  const check: CheckResult = { name, status };
  if (typeof durationMs === 'number') {
    check.durationMs = durationMs;
  }
  if (typeof error === 'string') {
    check.error = error;
  }
  return check;
}

/**
 * Run a case's EVAL.ts with `node --test` against the migrated project. This
 * happens after the agent has exited, so the agent never sees the grader.
 */
export async function grade(options: {
  evalFile: string;
  projectDir: string;
  commandEnv: Record<string, string>;
  sandboxProfile: string;
  reportPath: string;
  logFile: string;
}): Promise<GradeResult> {
  const reporter = pathToFileURL(path.join(import.meta.dirname, 'json-reporter.ts')).href;
  const result = await runCommand(
    process.execPath,
    [
      '--test',
      '--test-concurrency=1',
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${reporter}`,
      `--test-reporter-destination=${options.reportPath}`,
      options.evalFile,
    ],
    {
      cwd: path.dirname(options.evalFile),
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        EVAL_PROJECT_DIR: options.projectDir,
        EVAL_COMMAND_ENV: JSON.stringify(options.commandEnv),
        EVAL_SANDBOX_PROFILE: options.sandboxProfile,
      },
      timeoutMs: 20 * 60_000,
      logFile: options.logFile,
    },
  );
  const reported = existsSync(options.reportPath);
  const checks: Array<CheckResult> = [];
  let tests: number | undefined;
  for (const line of reported ? readFileSync(options.reportPath, 'utf8').split('\n') : []) {
    if (!line) {
      continue;
    }
    const entry = parseJsonObject(line, options.reportPath);
    if (entry.summary === true) {
      tests = typeof entry.tests === 'number' ? entry.tests : undefined;
    } else {
      checks.push(toCheckResult(entry));
    }
  }
  const passed = result.code === 0 && checks.length > 0 && checks.every((c) => c.status === 'pass');
  // A timeout stays a failure: the grader ran, and the project's commands hung.
  if (result.timedOut) {
    return { passed: false, checks };
  }
  let infraError: string | undefined;
  if (result.code === null) {
    const reason = result.output.trim().split('\n').at(-1) ?? '';
    infraError = `the grader did not run: ${reason || 'it was killed by a signal'}`;
  } else if (!reported || checks.length === 0) {
    infraError = `the grader reported no checks (exit ${result.code})`;
  } else if (tests === undefined) {
    infraError = `the grader did not finish ${path.basename(options.evalFile)}: it failed to load or crashed`;
  } else if (checks.length < tests) {
    infraError = `the grader reported ${checks.length} of ${tests} checks`;
  }
  return infraError === undefined
    ? { passed, checks }
    : { passed: false, checks, infraError: `${infraError} (see ${options.logFile})` };
}
