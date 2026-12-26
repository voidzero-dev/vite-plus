/**
 * Add the changes of Vite's `rolldown-canary` branch to the vendored Vite source.
 *
 * Vite keeps the changes for an unreleased Rolldown on that branch until the release.
 * A nightly build (rfcs/rolldown-nightly-builds.md) pins Vite `main` and records the
 * canary commits as `"canary": "<base>..<head>"` in `.upstream-versions.json`. Every
 * other build has no such field, and this script does nothing.
 *
 * Keep it free of package imports: CI runs it right after checkout, before dependencies
 * are installed.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import upstreamVersions from '../.upstream-versions.json' with { type: 'json' };

type VitePin = { repo: string; canary?: string };

// The build uses these files only. The tests and the lockfile change often on both
// branches and would add conflicts.
const CANARY_PATHS = ['packages/vite', ':(exclude,glob)**/__tests*/**'];

export function mergeViteCanary(rootDir: string = process.cwd()): void {
  const { repo, canary }: VitePin = upstreamVersions.vite;
  if (canary === undefined) {
    return;
  }
  const [, base, head] = /^([0-9a-f]{40})\.\.([0-9a-f]{40})$/.exec(canary) ?? [];
  if (!base || !head) {
    throw new Error(`[merge-vite-canary] Invalid commit range: ${canary}`);
  }

  const cwd = join(rootDir, 'vite');
  const git = (args: Array<string>, input?: string): string =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      input,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'inherit'],
    });

  const missing = [base, head].filter(
    (commit) => spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd }).status !== 0,
  );
  if (missing.length > 0) {
    // CI checks out one commit. Keep that checkout shallow instead of loading the history.
    const depth =
      git(['rev-parse', '--is-shallow-repository']).trim() === 'true' ? ['--depth=1'] : [];
    git(['fetch', '--quiet', ...depth, repo, ...missing]);
  }

  const patch = git(['diff', '--binary', '--full-index', base, head, '--', ...CANARY_PATHS]);
  if (patch === '') {
    // `git apply` rejects an empty patch. A range can change tests and other packages only.
    console.log(`[merge-vite-canary] rolldown-canary ${canary} changes no file of the build`);
    return;
  }
  git(['apply', '--3way', '--whitespace=nowarn'], patch);
  // brand-vite restores the files that it patches from HEAD, so commit the changes.
  git([
    '-c',
    'user.name=vite-plus',
    '-c',
    'user.email=vite-plus@localhost',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '--no-verify',
    '--allow-empty',
    '--message',
    `Merge rolldown-canary ${canary}`,
  ]);
  console.log(`[merge-vite-canary] ✓ Added rolldown-canary ${canary}`);
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.filename === realpathSync(process.argv[1])
) {
  mergeViteCanary();
}
