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
  const checks = existsSync(options.reportPath)
    ? readFileSync(options.reportPath, 'utf8')
        .split('\n')
        .flatMap((line) => (line ? [toCheckResult(parseJsonObject(line, options.reportPath))] : []))
    : [];
  return {
    passed: result.code === 0 && checks.length > 0 && checks.every((c) => c.status === 'pass'),
    checks,
  };
}
