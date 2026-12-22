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
import { pkgRoot } from '../utils/path.ts';
import { currentLoadRequest } from './load-request.ts';
import { variablesHiddenFrom } from './task-env.ts';
import { parseLoadOutput, withVarlockDefaults } from './varlock.ts';

export { VarlockExecError };

type ExecOptions = NonNullable<Parameters<typeof execSync>[1]> & { fullResult: true };

/**
 * Run `load`, and run it again when a cached `vp run` task hid variables that
 * the graph declares. The first graph names them also when its load failed,
 * for example because a required value is missing.
 */
function loadWithHiddenVariables(
  load: (hidden: Record<string, string>) => ExecVarlockResult,
): ExecVarlockResult {
  let result: ExecVarlockResult | undefined;
  let failure: unknown;
  try {
    result = load({});
  } catch (error) {
    failure = error;
  }
  const stdout =
    result?.stdout ?? (failure instanceof VarlockExecError ? failure.stdout : undefined);
  const graph = stdout === undefined ? undefined : parseLoadOutput(stdout);
  const hidden = graph === undefined ? {} : variablesHiddenFrom(graph);
  if (Object.keys(hidden).length > 0) {
    return load(hidden);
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
  const env = withVarlockDefaults(options.env ?? process.env);
  const deferred = request.allowsMissingBootValues ? ' --defer-boot-required' : '';
  try {
    return loadWithHiddenVariables((hidden) =>
      execSync(`${command} --env ${request.environment}${deferred}`, {
        ...options,
        // Like `findVarlockPackage`: the project first, then vite-plus.
        callerDir: pkgRoot,
        env: { ...env, ...hidden },
      }),
    );
  } catch (error) {
    // Without this class, the integration would not print the reason.
    const failure =
      error instanceof VarlockExecError
        ? error
        : new VarlockExecError(errorMessage(error), '', '', 1);
    // The integration prints nothing for an error without a text.
    throw request.isProvisional ? new VarlockExecError('', failure.stdout, '', 1) : failure;
  }
}
