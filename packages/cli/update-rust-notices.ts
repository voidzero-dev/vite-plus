import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { z } from 'zod';

import type { LinkedCrate } from './rust-crates.ts';
import {
  LICENSE_NAME_RE,
  listLinkedCrates,
  readRustNotices,
  run,
  rustNoticesPath,
  selectTexts,
} from './rust-crates.ts';

// Some crates ship without a license file. rust-notices.json has reviewed copies of their upstream
// notices, by crate and version. After a dependency upgrade, run this script and review the diff:
//   node packages/cli/update-rust-notices.ts
// It reads the license files at the commit that each new crate was published from. With --check, it
// changes nothing and fails if a notice is missing.

const packageJsonSchema = z.object({ napi: z.object({ targets: z.array(z.string()) }) });
const vcsInfoSchema = z.object({
  git: z.object({ sha1: z.string() }),
  path_in_vcs: z.string().default(''),
});

const { targets } = packageJsonSchema.parse(
  JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8')),
).napi;
const packages = ['vite-plus-cli', 'vp_global_cli', 'vp_trampoline', 'vp_installer'];
const cratesByLabel = new Map(
  targets
    .flatMap((target) => listLinkedCrates(packages, target))
    .filter(({ texts }) => texts.length === 0)
    .map((crate) => [crate.label, crate]),
);
const crates = [...cratesByLabel.values()];
const notices = readRustNotices();
const missing = crates.filter(({ label }) => !notices.some(({ sources }) => label in sources));

const checkouts = new Map<string, { dir: string; files: Array<string> }>();

/** Fetch the file list of a commit. Git downloads a file when `git show` reads it. */
function checkout(repository: string, commit: string) {
  const key = `${repository}#${commit}`;
  let result = checkouts.get(key);
  if (!result) {
    const dir = mkdtempSync(join(tmpdir(), 'rust-notices-'));
    result = { dir, files: [] };
    checkouts.set(key, result);
    run('git', ['init', '--quiet'], dir);
    run('git', ['remote', 'add', 'origin', repository], dir);
    run('git', ['fetch', '--quiet', '--depth=1', '--filter=blob:none', 'origin', commit], dir);
    result.files = run('git', ['ls-tree', '-r', '--name-only', commit], dir).split('\n');
  }
  return result;
}

/** Copy the license files next to the crate manifest and in its parent directories. */
function addUpstreamNotices({ label, license, repository, dir: crateDir }: LinkedCrate): boolean {
  if (!repository) {
    return false;
  }
  const { git, path_in_vcs } = vcsInfoSchema.parse(
    JSON.parse(readFileSync(join(crateDir, '.cargo_vcs_info.json'), 'utf8')),
  );
  const url = repository.replace(/\/$/, '').replace(/\.git$/, '');
  const { dir, files } = checkout(url, git.sha1);
  const upstreamTexts = files
    .filter((file) => {
      const parent = posix.dirname(file);
      return (
        LICENSE_NAME_RE.test(posix.basename(file)) &&
        (parent === '.' || `${path_in_vcs}/`.startsWith(`${parent}/`))
      );
    })
    .map((file) => ({ file, text: run('git', ['show', `${git.sha1}:${file}`], dir) }));
  const selected = selectTexts(
    license,
    upstreamTexts.map(({ text }) => text),
  );
  for (const { file, text } of upstreamTexts.filter((entry) => selected.includes(entry.text))) {
    const content = text.replaceAll('\r\n', '\n').trimEnd();
    let notice = notices.find((entry) => entry.text.join('\n') === content);
    if (!notice) {
      notice = { sources: {}, text: content.split('\n') };
      notices.push(notice);
    }
    notice.sources[label] = `${url}/blob/${git.sha1}/${file}`;
  }
  return selected.length > 0;
}

/** Remove crate versions that Vite+ does not link. The names of other components have no version. */
function removeUnusedNotices() {
  return notices.flatMap(({ sources, text }) => {
    const entries = Object.entries(sources)
      .filter(([label]) => cratesByLabel.has(label) || !/ \d/.test(label))
      .toSorted(([a], [b]) => a.localeCompare(b));
    return entries.length > 0 ? { sources: Object.fromEntries(entries), text } : [];
  });
}

let unresolved = missing;
if (!process.argv.includes('--check')) {
  try {
    unresolved = missing.filter((crate) => !addUpstreamNotices(crate));
  } finally {
    for (const { dir } of checkouts.values()) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const sorted = removeUnusedNotices().toSorted((a, b) =>
    Object.keys(a.sources)[0].localeCompare(Object.keys(b.sources)[0]),
  );
  writeFileSync(rustNoticesPath, `${JSON.stringify(sorted, null, 2)}\n`);
}
if (unresolved.length > 0) {
  const list = unresolved.map(({ label, sourceUrl }) => `- ${label} ${sourceUrl}`).join('\n');
  throw new Error(
    process.argv.includes('--check')
      ? `rust-notices.json has no notice for these crates. Run "node packages/cli/update-rust-notices.ts" and review the diff.\n${list}`
      : `These crates have no license file at their upstream commit. Add their notices to rust-notices.json by hand.\n${list}`,
  );
}
