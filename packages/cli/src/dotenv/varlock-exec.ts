// `varlock/exec-sync-varlock` for the bundled `@varlock/vite-integration`:
// `varlockExecPlugin` in tsdown.config.ts resolves its import to this module.
//
// The integration runs `varlock load` as soon as it is imported, in the
// working directory, and passes no environment. Vite+ knows the schema root
// and the Vite mode later, when Vite resolves the config. So this module
// refuses the load at import, and adds options to the loads that follow
// (`loadSchema` in load-schema.ts).

import type { ExecVarlockResult } from 'varlock/exec-sync-varlock';
import { execSyncVarlock as execSync, VarlockExecError } from 'varlock/exec-sync-varlock';

import { errorMessage } from '../utils/error.ts';
import { parseEnvGraph } from './env-graph.ts';
import {
  currentLoadRequest,
  recordAppliedGraph,
  recordFailedGraph,
  requestLoad,
} from './load-request.ts';
import { hiddenVariable, variablesHiddenFrom } from './task-env.ts';
import { withVarlockDefaults } from './varlock.ts';

export { VarlockExecError };

type ExecOptions = NonNullable<Parameters<typeof execSync>[1]> & { fullResult: true };

/** `stdout` without the lines that a plugin of the schema prints, because the integration parses all of it. */
function onlyGraph(stdout: string): string {
  const graph = parseEnvGraph(stdout);
  return graph === undefined ? stdout : JSON.stringify(graph);
}

/** Run varlock. The output of a load that passes or fails has only the graph. */
function runVarlock(command: string, options: ExecOptions): ExecVarlockResult {
  try {
    const result = execSync(command, options);
    return { ...result, stdout: onlyGraph(result.stdout) };
  } catch (error) {
    if (error instanceof VarlockExecError) {
      error.stdout = onlyGraph(error.stdout);
    }
    throw error;
  }
}

/**
 * Run varlock with `env`, and run it again as long as a cached `vp run` task
 * hides variables that the load needs. A graph names them also when its load
 * failed, for example because a required value is missing. With another value,
 * the schema can load a file that names more of them.
 */
function runWithHiddenVariables(
  command: string,
  options: ExecOptions,
  env: NodeJS.ProcessEnv,
): ExecVarlockResult {
  let result: ExecVarlockResult | undefined;
  let failure: unknown;
  try {
    result = runVarlock(command, { ...options, env });
  } catch (error) {
    failure = error;
  }
  const stdout =
    result?.stdout ?? (failure instanceof VarlockExecError ? failure.stdout : undefined);
  const graph = stdout === undefined ? undefined : parseEnvGraph(stdout);
  const hidden = graph === undefined ? {} : variablesHiddenFrom(graph, env);
  if (Object.keys(hidden).length > 0) {
    return runWithHiddenVariables(command, options, { ...env, ...hidden });
  }
  if (result === undefined) {
    throw failure;
  }
  return result;
}

/** Run `varlock load` for the integration, with the options of the current request. */
export function execSyncVarlock(command: string, options: ExecOptions): ExecVarlockResult {
  const request = currentLoadRequest();
  if (request === undefined) {
    // The integration ignores an error of another class than
    // `VarlockExecError`. It then has no valid env, so a build that never
    // loads the schema stops.
    throw new Error('Vite+ loads the schema when Vite resolves the config.');
  }
  const { knownGraph } = request;
  if (knownGraph !== undefined) {
    // A later load reads the env files again.
    requestLoad({ ...request, knownGraph: undefined });
    recordAppliedGraph(knownGraph);
    return { stdout: JSON.stringify(knownGraph), stderr: '' };
  }
  const env = withVarlockDefaults({
    ...(options.env ?? process.env),
    ...request.variables,
    ...request.testEnv,
  });
  // The keys of varlock are in this directory. Only varlock gets it, so the
  // rest of a cached task sees no variable that its config does not name.
  const configHome = env.XDG_CONFIG_HOME ?? hiddenVariable('XDG_CONFIG_HOME');
  if (configHome !== undefined) {
    env.XDG_CONFIG_HOME = configHome;
  }
  const deferred = request.allowsMissingBootValues ? ' --defer-boot-required' : '';
  try {
    const result = runWithHiddenVariables(
      `${command} --env ${request.environment}${deferred}`,
      // varlock looks for its command in the directory of the schema, then here.
      { ...options, callerDir: request.varlockDirectory },
      env,
    );
    const graph = parseEnvGraph(result.stdout);
    if (graph !== undefined) {
      recordAppliedGraph(graph);
    }
    return result;
  } catch (error) {
    // Without this class, the integration would not print the reason.
    const failure =
      error instanceof VarlockExecError
        ? error
        : new VarlockExecError(errorMessage(error), '', '', 1);
    const graph = parseEnvGraph(failure.stdout);
    if (graph !== undefined) {
      recordFailedGraph(graph);
    }
    // The integration prints nothing for an error without a text.
    throw request.isProvisional ? new VarlockExecError('', failure.stdout, '', 1) : failure;
  }
}
