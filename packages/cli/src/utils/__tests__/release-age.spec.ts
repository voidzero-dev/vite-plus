import { describe, expect, it } from 'vitest';

import { parseReleaseAgeBlocks } from '../release-age.ts';

describe('parseReleaseAgeBlocks', () => {
  it.each([
    [
      'npm',
      'npm error code ETARGET\nnpm error notarget No matching version found for @oxc-project/types@=0.164.0 with a date before 12/18/2026, 1:49:23 AM.\n',
      ['@oxc-project/types@0.164.0'],
    ],
    [
      'npm, for a range',
      'npm error notarget No matching version found for @oxc-project/types@>=0.164.0 <0.165.0 || ^0.165.0 with a date before 12/18/2026, 1:56:42 AM.\n',
      ['@oxc-project/types@>=0.164.0 <0.165.0 || ^0.165.0'],
    ],
    [
      'pnpm 11 and 12',
      `Error: ERR_PNPM_NO_MATURE_MATCHING_VERSION
  ╰─▶ 2 versions do not meet the minimumReleaseAge constraint:
        @oxc-project/runtime@0.164.0 was published at 2026-12-21T18:33:12.507Z, within the minimumReleaseAge cutoff (2026-12-17T17:50:20.039Z)
        @oxc-project/types@0.164.0 was published at 2026-12-21T18:33:06.794Z, within the minimumReleaseAge cutoff (2026-12-17T17:50:20.039Z)
`,
      ['@oxc-project/runtime@0.164.0', '@oxc-project/types@0.164.0'],
    ],
    [
      'pnpm 10',
      ' ERR_PNPM_NO_MATURE_MATCHING_VERSION  Version 0.164.0 (released 2 days ago) of @oxc-project/types does not meet the minimumReleaseAge constraint\n',
      ['@oxc-project/types@0.164.0'],
    ],
    [
      'pnpm 10, for the alias `foo`',
      ` ERR_PNPM_NO_MATURE_MATCHING_VERSION  Version 0.164.0 (released 2 days ago) of foo does not meet the minimumReleaseAge constraint

This error happened while installing a direct dependency of /project

The latest release of @oxc-project/types is "0.164.0". Published at 12/22/2026
`,
      ['@oxc-project/types@0.164.0'],
    ],
    [
      'pnpm before 10.27',
      ' ERR_PNPM_NO_MATURE_MATCHING_VERSION  No matching version found for @oxc-project/types@=0.164.0 published by Fri Dec 18 2026 01:57:14 GMT+0800 (Singapore Standard Time) while fetching it from https://registry.npmjs.org/. Version 0.164.0 satisfies the specs but was released at Tue Dec 22 2026 02:33:06 GMT+0800 (Singapore Standard Time)\n',
      ['@oxc-project/types@0.164.0'],
    ],
    [
      'Yarn',
      '➤ YN0016: │ @oxc-project/runtime@npm:=0.164.0: All versions satisfying "=0.164.0" are quarantined\n',
      ['@oxc-project/runtime@0.164.0'],
    ],
    [
      'Yarn, for the alias `foo`',
      '➤ YN0016: │ foo@npm:@oxc-project/types@0.164.0: All versions satisfying "0.164.0" are quarantined\n',
      ['@oxc-project/types@0.164.0'],
    ],
    [
      'Bun, which can repeat a package',
      `error: No version matching "=0.164.0" found for specifier "@oxc-project/types" (blocked by minimum-release-age: 604800 seconds)
error: No version matching "=0.30.2" found for specifier "yuku" (blocked by minimum-release-age: 604800 seconds)
error: No version matching "=0.164.0" found for specifier "@oxc-project/types" (blocked by minimum-release-age: 604800 seconds)
`,
      ['@oxc-project/types@0.164.0', 'yuku@0.30.2'],
    ],
    [
      'Bun, for an alias',
      'error: No version matching "npm:@oxc-project/types@0.164.0" found for specifier "@oxc-project/types" (blocked by minimum-release-age: 604800 seconds)\n',
      ['@oxc-project/types@0.164.0'],
    ],
    [
      'a colored terminal',
      '➤ YN0016: │ \u001B[38;5;166m@oxc-project/\u001B[39m\u001B[38;5;173mtypes\u001B[39m\u001B[38;5;111m@\u001B[39m\u001B[38;5;111mnpm:=0.164.0\u001B[39m: All versions satisfying "=0.164.0" are quarantined\n',
      ['@oxc-project/types@0.164.0'],
    ],
  ])('finds the blocked packages in the output of %s', (_packageManager, output, expected) => {
    expect(parseReleaseAgeBlocks(output)).toEqual(expected);
  });

  it.each([
    'npm error notarget No matching version found for vite@99.0.0.\n',
    ' ERR_PNPM_NO_MATCHING_VERSION  No matching version found for vite@99.0.0 while fetching it from https://registry.npmjs.org/\n',
    'error: No version matching "=99.0.0" found for specifier "vite" (but package exists)\n',
    '➤ YN0082: │ vite@npm:99.0.0: No candidates found\n',
  ])('ignores a version that does not exist: %s', (output) => {
    expect(parseReleaseAgeBlocks(output)).toEqual([]);
  });

  it('stays fast on a long line without spaces, such as a crash in minified code', () => {
    const start = performance.now();
    expect(parseReleaseAgeBlocks('a'.repeat(200_000))).toEqual([]);
    // Without an anchor at the start of a word, this takes more than 10 seconds.
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
