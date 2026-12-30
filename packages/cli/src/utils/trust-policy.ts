import { stripVTControlCharacters } from 'node:util';

/** pnpm 12 wraps long lines and starts the next one with `│`. */
const BLOCKED_RELEASE_REPORT = /trust[\s│]+downgrade[\s│]+for/;

/**
 * What to do before the next install if pnpm's `trustPolicy` blocks a release that the output
 * names. This does not say that the policy caused the failure, because a script or a hook can run
 * pnpm for another project.
 */
export function describeTrustPolicyFix(output: string): string | undefined {
  return BLOCKED_RELEASE_REPORT.test(stripVTControlCharacters(output))
    ? "If pnpm's `trustPolicy` blocks a release named in pnpm's output and you trust it, first allow it with `trustPolicyExclude` in pnpm-workspace.yaml (pnpm 10.22 or later)."
    : undefined;
}
