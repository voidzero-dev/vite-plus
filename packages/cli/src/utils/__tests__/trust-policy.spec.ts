import { describe, expect, it } from 'vitest';

import { describeTrustPolicyFix } from '../trust-policy.ts';

const pnpm10 = ` ERR_PNPM_TRUST_DOWNGRADE  High-risk trust downgrade for "vite@5.4.21" (possible package takeover)

This error happened while installing the dependencies of vitepress@1.6.4
`;

const pnpm12 = `Error:   × installing dependencies
  ╰─▶ Failed to resolve dependency tree: Failed to resolve: High-risk trust
      │ downgrade for "vite@5.4.21" (possible package takeover)
`;

const ndjson = String.raw`{"level":"error","err":{"code":"ERR_PNPM_TRUST_DOWNGRADE","message":"High-risk trust downgrade for \"vite@5.4.21\" (possible package takeover)"}}`;

describe('describeTrustPolicyFix', () => {
  it.each([
    ['pnpm 10', pnpm10],
    ['pnpm 12, which wraps long lines', pnpm12],
    ['`reporter: ndjson`', ndjson],
  ])('says how to allow the blocked release: %s', (_name, output) => {
    expect(describeTrustPolicyFix(output)).toBe(
      "If pnpm's `trustPolicy` blocks a release named in pnpm's output and you trust it, first allow it with `trustPolicyExclude` in pnpm-workspace.yaml (pnpm 10.22 or later).",
    );
  });

  it('adds nothing if pnpm chose an older release and failed for another reason', () => {
    expect(
      describeTrustPolicyFix(`[WARN] Skipped trust downgrades rejected by trustPolicy: vite@5.4.21, vite@5.4.20. Resolved vite@5.4.19 instead.
[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/x: Not Found - 404
`),
    ).toBeUndefined();
  });
});
