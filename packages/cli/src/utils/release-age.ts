import { stripVTControlCharacters } from 'node:util';

import { isValidRange } from 'verkit';

const blockedByPolicy = (packages: Array<string>) =>
  `Your release-age policy blocks ${packages.join(', ')}.`;

const itOrThem = (packages: Array<string>) => (packages.length > 1 ? 'them' : 'it');

/** For a delay that moves with the time, so that a later install can work. */
const adviseToWait = (packages: Array<string>) =>
  `${blockedByPolicy(packages)} Wait until the policy accepts ${itOrThem(packages)}, or exempt ${itOrThem(packages)}.`;

/**
 * The delay of pnpm moves with the time, except when one of these settings fixes the cutoff:
 * `time-based` does that for a dependency of a dependency.
 */
const adviseToWaitForPnpm = (packages: Array<string>) =>
  `${blockedByPolicy(packages)} Exempt ${itOrThem(packages)}, or wait until the policy accepts ${itOrThem(packages)} (waiting may not help if your pnpm settings have \`resolutionMode: time-based\` or \`referenceTime\`).`;

/**
 * npm does not say which setting gave the cutoff: `min-release-age` or a fixed `before`. It also
 * prints the same text for a version that does not exist.
 */
const adviseToCheckNpm = (packages: Array<string>) =>
  `npm found no release of ${packages.join(', ')} that it accepts. Check that the version exists, and review \`before\` and \`min-release-age\` in your npm config.`;

/**
 * How each package manager reports a release that is newer than the release-age policy accepts.
 * `target` is the real name of a package that is installed under an alias.
 */
const BLOCKED_RELEASE_REPORTS = [
  {
    // npm
    pattern:
      /No matching version found for (?<name>@?[^@\s]+)@(?<version>.+?) with a date before /g,
    describe: adviseToCheckNpm,
  },
  {
    // npm, when the cutoff leaves no version of the package
    pattern: /No versions available for (?<name>\S+)/g,
    describe: adviseToCheckNpm,
  },
  {
    // pnpm 11 and 12. Some releases of pnpm 12 wrap the lines at 80 columns.
    pattern:
      /(?<![^\s"])(?<name>@?[^@\s"]+)@(?<version>[^\s"]+)"?\s+was\s+published\s+at\s+\S+\s+within\s+the\s+minimumReleaseAge\s+cutoff/g,
    describe: adviseToWaitForPnpm,
  },
  {
    // pnpm 10.27 and later
    pattern:
      /Version (?<version>\S+) \([^)]*\) of (?<name>\S+) does not meet the minimumReleaseAge constraint(?:[^"]*?The latest release of (?<target>\S+) is)?/g,
    describe: adviseToWaitForPnpm,
  },
  {
    // pnpm 10 before 10.27 prints only a date. `resolutionMode: time-based` sets one too.
    pattern:
      /No matching version found for (?<name>@?[^@\s]+)@.{1,300}? published by .{1,100}? while fetching it from \S+ Version (?<version>\S+) satisfies the specs but was released at /g,
    describe: (packages: Array<string>) =>
      `${blockedByPolicy(packages)} Review \`minimumReleaseAge\` and \`resolutionMode\` in your pnpm settings.`,
  },
  {
    // Yarn
    pattern:
      /(?<!\S)(?<name>@?[^@\s]+)@npm:(?:(?<target>@?[^@\s]+)@)?.+?: All versions satisfying "(?<version>[^"]+)" are quarantined/g,
    describe: adviseToWait,
  },
  {
    // Yarn, for a dist-tag
    pattern:
      /(?<!\S)(?<name>@?[^@\s]+)@npm:(?:(?<target>@?[^@\s]+)@)?.+?: The version for tag "(?<version>[^"]+)" is quarantined/g,
    describe: adviseToWait,
  },
  {
    // Bun. Before 1.4.4, it prints the name first.
    pattern:
      /No version matching "(?<name>[^"]+)" found for specifier "(?<version>[^"]+)" \(blocked by minimum-release-age/g,
    describe: adviseToWait,
  },
  {
    // Bun, for a dist-tag
    pattern:
      /Package "(?<name>[^"]+)" with tag "(?<version>[^"]+)" not found \(all versions blocked by minimum-release-age/g,
    describe: adviseToWait,
  },
  {
    // Bun, for a version that it already selected
    pattern:
      /Version "(?<name>@?[^@"]+)@(?<version>[^"]+)" was published within minimum release age/g,
    describe: adviseToWait,
  },
];

/** Whether Bun printed this text as the version. An alias has the version `npm:<name>@<version>`. */
const isBunVersion = (text: string) => text.startsWith('npm:') || isValidRange(text);

/**
 * Explain a failed install that a release-age policy caused: the packages, such as `vite@8.0.0`,
 * and what to do before the next install. Returns `undefined` for other failures.
 */
export function describeReleaseAgeBlock(output: string): string | undefined {
  const text = stripVTControlCharacters(output);
  const blocks = BLOCKED_RELEASE_REPORTS.flatMap(({ pattern, describe }) =>
    Array.from(text.matchAll(pattern), ({ groups = {} }) => {
      let name = groups.target ?? groups.name;
      let version = groups.version ?? '';
      if (version && isBunVersion(name) && !isBunVersion(version)) {
        [name, version] = [version, name];
      }
      version = version
        .replace(/^npm:@?[^@]+@?/, '')
        .trim()
        // Vite+ pins a version as `=1.2.3`.
        .replace(/^=/, '');
      return { describe, release: version ? `${name}@${version}` : name };
    }),
  );
  return blocks[0]?.describe([...new Set(blocks.map(({ release }) => release))]);
}
