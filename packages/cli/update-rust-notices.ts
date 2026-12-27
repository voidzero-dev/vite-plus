import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { z } from 'zod';

import type { LinkedCrate } from './rust-crates.ts';
import {
  findNotice,
  LICENSE_NAME_RE,
  listComponents,
  listLinkedCrates,
  readRustNotices,
  run,
  rustNoticesPath,
  selectTexts,
} from './rust-crates.ts';

// Some crates ship without a license file. rust-notices.json has reviewed copies of their upstream
// notices, by crate and version, and the notices of other linked components. After a dependency upgrade, run this script and review the diff:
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
const crates = new Map(
  targets
    .flatMap((target) => listLinkedCrates(packages, target))
    .filter(({ texts }) => texts.length === 0)
    .map((crate) => [crate.label, crate]),
);
const labels = new Set([
  ...crates.keys(),
  ...targets.flatMap((target) => listComponents(packages, target)).map(({ label }) => label),
]);
const notices = readRustNotices();
const findMissing = () => [...labels].flatMap((label) => findNotice(notices, label).missing);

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
function addUpstreamNotices({ label, license, repository, dir: crateDir }: LinkedCrate) {
  if (!repository) {
    return;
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
  const entries = upstreamTexts
    .filter(({ text }) => selected.includes(text))
    .map(({ file, text }) => ({
      url: `${url}/blob/${git.sha1}/${file}`,
      content: text.replaceAll('\r\n', '\n').trimEnd(),
    }));
  if (entries.length === 0) {
    return;
  }
  notices.files[label] = entries.map((entry) => entry.url);
  for (const entry of entries) {
    const known = notices.texts.find(({ text }) => text.join('\n') === entry.content);
    if (!known) {
      notices.texts.push({ sources: [entry.url], text: entry.content.split('\n') });
    } else if (!known.sources.includes(entry.url)) {
      known.sources.push(entry.url);
    }
  }
}

/** Sort the notices, and remove those of code that Vite+ does not link. */
function writeNotices() {
  const files = Object.entries(notices.files)
    .filter(([label]) => labels.has(label))
    .toSorted(([a], [b]) => a.localeCompare(b));
  const usedFiles = new Set(files.flatMap(([, urls]) => urls));
  const texts = notices.texts
    .map(({ sources, text }) => ({
      sources: sources.filter((source) => usedFiles.has(source)).toSorted(),
      text,
    }))
    .filter(({ sources }) => sources.length > 0)
    .toSorted((a, b) => a.sources[0].localeCompare(b.sources[0]));
  writeFileSync(
    rustNoticesPath,
    `${JSON.stringify({ files: Object.fromEntries(files), texts }, null, 2)}\n`,
  );
}

const isCheck = process.argv.includes('--check');
if (!isCheck) {
  try {
    for (const crate of crates.values()) {
      if (findNotice(notices, crate.label).missing.length > 0) {
        addUpstreamNotices(crate);
      }
    }
  } finally {
    for (const { dir } of checkouts.values()) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  writeNotices();
}
const missing = findMissing();
if (missing.length > 0) {
  const list = missing.map((notice) => `- ${notice}`).join('\n');
  throw new Error(
    isCheck
      ? `rust-notices.json does not have these notices. Run "node packages/cli/update-rust-notices.ts" and review the diff.\n${list}`
      : `The script cannot copy these notices, because it found no license file at the upstream commit. Add them to rust-notices.json by hand.\n${list}`,
  );
}
