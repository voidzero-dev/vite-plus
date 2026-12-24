import { describe, expect, it } from 'vitest';

import { describeReleaseAgeBlock } from '../release-age.ts';

const WAIT_FOR_ONE = 'Wait until the policy accepts it, or exempt it.';
const WAIT_FOR_ALL = 'Wait until the policy accepts them, or exempt them.';
const npm = (packages: string) =>
  `npm found no release of ${packages} that it accepts. Check that the version exists, and review \`before\` and \`min-release-age\` in your npm config.`;
const blocked = (packages: string, advice: string) =>
  `Your release-age policy blocks ${packages}. ${advice}`;

describe('describeReleaseAgeBlock', () => {
  // npm prints the same text for `min-release-age`, a fixed `before`, and a version that does
  // not exist, so the advice must not be to wait.
  it.each([
    [
      'a version',
      'npm error code ETARGET\nnpm error notarget No matching version found for @oxc-project/types@=0.164.0 with a date before 12/18/2026, 1:49:23 AM.\n',
      npm('@oxc-project/types@0.164.0'),
    ],
    [
      'a package whose name is also a range',
      'npm error notarget No matching version found for x@1.0.0 with a date before 12/18/2026, 1:49:23 AM.\n',
      npm('x@1.0.0'),
    ],
    [
      'a range',
      'npm error notarget No matching version found for @oxc-project/types@>=0.164.0 <0.165.0 || ^0.165.0 with a date before 12/18/2026, 1:56:42 AM.\n',
      npm('@oxc-project/types@>=0.164.0 <0.165.0 || ^0.165.0'),
    ],
    [
      'a range, when the cutoff leaves no version of the package',
      'npm error code ENOVERSIONS\nnpm error No versions available for yuku\nnpm error A complete log of this run can be found in: /project/_logs/debug-0.log\n',
      npm('yuku'),
    ],
  ])('asks to check the version and the settings for npm: %s', (_name, output, expected) => {
    expect(describeReleaseAgeBlock(output)).toBe(expected);
  });

  it.each([
    [
      'pnpm 11',
      `[ERR_PNPM_NO_MATURE_MATCHING_VERSION] 2 versions do not meet the minimumReleaseAge constraint:
  @oxc-project/runtime@0.164.0 was published at 2026-12-21T18:33:12.507Z, within the minimumReleaseAge cutoff (2026-12-17T17:50:20.039Z)
  @oxc-project/types@0.164.0 was published at 2026-12-21T18:33:06.794Z, within the minimumReleaseAge cutoff (2026-12-17T17:50:20.039Z)

Run the install interactively to approve these picks, or add them to minimumReleaseAgeExclude in pnpm-workspace.yaml, or wait for the packages to mature past the configured cutoff.
`,
      '@oxc-project/runtime@0.164.0, @oxc-project/types@0.164.0',
    ],
    [
      'pnpm 11, for a config dependency',
      'Configuration dependency "yuku@0.30.2" was published at 2026-12-21T18:33:12.507Z, within the minimumReleaseAge cutoff (2026-12-17T17:50:20.039Z)\n',
      'yuku@0.30.2',
    ],
    [
      'pnpm 12',
      `  ╰─▶ 1 version does not meet the minimumReleaseAge constraint:
        @oxc-project/types@0.164.0 was published at 2026-12-21T18:33:06.794Z, within the minimumReleaseAge cutoff (2026-12-17T17:56:36.603Z)
  help: Run the install interactively to approve these picks, add them to minimumReleaseAgeExclude in pnpm-workspace.yaml, or wait for the packages to mature (move referenceTime forward if it is set).
`,
      '@oxc-project/types@0.164.0',
    ],
    [
      'pnpm 12.7 to 12.16, which wrap the lines',
      `  ╰─▶ 1 version does not meet the minimumReleaseAge constraint:
        yuku@0.30.2 was published at 2026-12-23T18:28:14.390Z, within the
      minimumReleaseAge cutoff (2026-12-17T18:28:35.395Z)
  help: Run the install interactively to approve these picks, add them to
        minimumReleaseAgeExclude in pnpm-workspace.yaml, or wait for the
        packages to mature.
`,
      'yuku@0.30.2',
    ],
    [
      'pnpm 10',
      ' ERR_PNPM_NO_MATURE_MATCHING_VERSION  Version 0.164.0 (released 2 days ago) of @oxc-project/types does not meet the minimumReleaseAge constraint\n',
      '@oxc-project/types@0.164.0',
    ],
    [
      'pnpm 10, for the alias `foo`',
      ` ERR_PNPM_NO_MATURE_MATCHING_VERSION  Version 0.164.0 (released 2 days ago) of foo does not meet the minimumReleaseAge constraint

This error happened while installing a direct dependency of /project

The latest release of @oxc-project/types is "0.164.0". Published at 12/22/2026
`,
      '@oxc-project/types@0.164.0',
    ],
  ])('names the pnpm settings with which waiting does not help: %s', (_name, output, packages) => {
    const them = packages.includes(', ') ? 'them' : 'it';
    expect(describeReleaseAgeBlock(output)).toBe(
      blocked(
        packages,
        `Exempt ${them}, or wait until the policy accepts ${them} (waiting does not help if your pnpm settings have \`resolutionMode: time-based\` or \`referenceTime\`).`,
      ),
    );
  });

  it('asks to review the pnpm settings before 10.27, which prints only a date', () => {
    expect(
      describeReleaseAgeBlock(
        ' ERR_PNPM_NO_MATURE_MATCHING_VERSION  No matching version found for @oxc-project/types@=0.164.0 published by Fri Dec 18 2026 01:57:14 GMT+0800 (Singapore Standard Time) while fetching it from https://registry.npmjs.org/. Version 0.164.0 satisfies the specs but was released at Tue Dec 22 2026 02:33:06 GMT+0800 (Singapore Standard Time)\n',
      ),
    ).toBe(
      blocked(
        '@oxc-project/types@0.164.0',
        'Review `minimumReleaseAge` and `resolutionMode` in your pnpm settings.',
      ),
    );
  });

  it.each([
    [
      'Yarn',
      '➤ YN0016: │ @oxc-project/runtime@npm:=0.164.0: All versions satisfying "=0.164.0" are quarantined\n',
      '@oxc-project/runtime@0.164.0',
    ],
    [
      'Yarn, for the alias `foo`',
      '➤ YN0016: │ foo@npm:@oxc-project/types@0.164.0: All versions satisfying "0.164.0" are quarantined\n',
      '@oxc-project/types@0.164.0',
    ],
    [
      'Yarn, for a dist-tag',
      '➤ YN0016: │ yuku@npm:latest: The version for tag "latest" is quarantined, and no lower version is available\n',
      'yuku@latest',
    ],
    [
      'Bun, which can repeat a package',
      `error: No version matching "=0.164.0" found for specifier "@oxc-project/types" (blocked by minimum-release-age: 604800 seconds)
error: No version matching "=0.30.2" found for specifier "yuku" (blocked by minimum-release-age: 604800 seconds)
error: No version matching "=0.164.0" found for specifier "@oxc-project/types" (blocked by minimum-release-age: 604800 seconds)
`,
      '@oxc-project/types@0.164.0, yuku@0.30.2',
    ],
    [
      'Bun before 1.4.4, which prints the name first',
      `error: No version matching "@oxc-project/types" found for specifier "=0.164.0" (blocked by minimum-release-age: 604800 seconds)
error: No version matching "yuku" found for specifier ">=0.30.0 <0.31.0" (blocked by minimum-release-age: 604800 seconds)
error: No version matching "@oxc-project/runtime" found for specifier "npm:@oxc-project/runtime@0.164.0" (blocked by minimum-release-age: 604800 seconds)
`,
      '@oxc-project/types@0.164.0, yuku@>=0.30.0 <0.31.0, @oxc-project/runtime@0.164.0',
    ],
    [
      'Bun, for names and versions that look alike',
      `error: No version matching "v0.30.2" found for specifier "yuku" (blocked by minimum-release-age: 604800 seconds)
error: No version matching "7zip-bin" found for specifier "^5.2.0" (blocked by minimum-release-age: 604800 seconds)
error: No version matching " 1.0.0 || 1.1.0" found for specifier "v8-to-istanbul" (blocked by minimum-release-age: 604800 seconds)
`,
      'yuku@v0.30.2, 7zip-bin@^5.2.0, v8-to-istanbul@1.0.0 || 1.1.0',
    ],
    [
      'Bun, for a dist-tag',
      'error: Package "yuku" with tag "latest" not found (all versions blocked by minimum-release-age: 259200 seconds)\n',
      'yuku@latest',
    ],
    [
      'Bun, for a selected version',
      'error: Version "@oxc-project/types@0.163.0" was published within minimum release age of 259200 seconds\n',
      '@oxc-project/types@0.163.0',
    ],
    [
      'Bun, for an alias',
      'error: No version matching "npm:@oxc-project/types@0.164.0" found for specifier "@oxc-project/types" (blocked by minimum-release-age: 604800 seconds)\n',
      '@oxc-project/types@0.164.0',
    ],
    [
      'Bun, for an alias without a version',
      'error: No version matching "npm:yuku" found for specifier "yuku" (blocked by minimum-release-age: 604800 seconds)\n',
      'yuku',
    ],
    [
      'Bun before 1.4.4, for an alias without a version',
      'error: No version matching "yuku" found for specifier "npm:yuku" (blocked by minimum-release-age: 604800 seconds)\n',
      'yuku',
    ],
    [
      'a colored terminal',
      '➤ YN0016: │ \u001B[38;5;166m@oxc-project/\u001B[39m\u001B[38;5;173mtypes\u001B[39m\u001B[38;5;111m@\u001B[39m\u001B[38;5;111mnpm:=0.164.0\u001B[39m: All versions satisfying "=0.164.0" are quarantined\n',
      '@oxc-project/types@0.164.0',
    ],
  ])('advises to wait when the delay moves with the time: %s', (_name, output, packages) => {
    expect(describeReleaseAgeBlock(output)).toBe(
      blocked(packages, packages.includes(', ') ? WAIT_FOR_ALL : WAIT_FOR_ONE),
    );
  });

  it.each([
    'npm error notarget No matching version found for vite@99.0.0.\n',
    ' ERR_PNPM_NO_MATCHING_VERSION  No matching version found for vite@99.0.0 while fetching it from https://registry.npmjs.org/\n',
    'error: No version matching "=99.0.0" found for specifier "vite" (but package exists)\n',
    '➤ YN0082: │ vite@npm:99.0.0: No candidates found\n',
  ])('ignores a version that does not exist: %s', (output) => {
    expect(describeReleaseAgeBlock(output)).toBeUndefined();
  });

  it('stays fast on a long line without spaces, such as a crash in minified code', () => {
    const start = performance.now();
    expect(describeReleaseAgeBlock('a'.repeat(200_000))).toBeUndefined();
    // Without an anchor at the start of a word, this takes more than 10 seconds.
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
