import { stripVTControlCharacters } from 'node:util';

/**
 * How each package manager reports a release that is newer than the release-age policy accepts.
 * `target` is the real name of a package that is installed under an alias.
 */
const BLOCKED_RELEASE_PATTERNS = [
  // npm. It prints the same text for a version that does not exist.
  /No matching version found for (?<name>@?[^@\s]+)@(?<version>.+?) with a date before /g,
  // pnpm 11 and 12
  /(?<!\S)(?<name>@?[^@\s]+)@(?<version>\S+) was published at \S+, within the minimumReleaseAge cutoff/g,
  // pnpm 10.27 and later
  /Version (?<version>\S+) \([^)]*\) of (?<name>\S+) does not meet the minimumReleaseAge constraint(?:[^"]*?The latest release of (?<target>\S+) is)?/g,
  // pnpm 10 before 10.27
  /No matching version found for (?<name>@?[^@\s]+)@.+? published by .+? while fetching it from \S+ Version (?<version>\S+) satisfies the specs but was released at /g,
  // Yarn
  /(?<!\S)(?<name>@?[^@\s]+)@npm:(?:(?<target>@?[^@\s]+)@)?.+?: All versions satisfying "(?<version>[^"]+)" are quarantined/g,
  // Bun
  /No version matching "(?:npm:@?[^@"]+@)?(?<version>[^"]+)" found for specifier "(?<name>[^"]+)" \(blocked by minimum-release-age/g,
];

/** The packages, such as `vite@8.0.0`, that a release-age policy blocked in a failed install. */
export function parseReleaseAgeBlocks(output: string): Array<string> {
  const text = stripVTControlCharacters(output);
  const blocks = BLOCKED_RELEASE_PATTERNS.flatMap((pattern) =>
    Array.from(text.matchAll(pattern), ({ groups = {} }) => {
      // Vite+ pins a version as `=1.2.3`.
      const version = groups.version.replace(/^=/, '');
      return `${groups.target ?? groups.name}@${version}`;
    }),
  );
  return [...new Set(blocks)];
}
