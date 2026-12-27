import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

import { z } from 'zod';

const cargoMetadataSchema = z.object({
  packages: z.array(
    z.object({
      name: z.string(),
      version: z.string(),
      license: z.string().nullable(),
      repository: z.string().nullable(),
      source: z.string().nullable(),
      manifest_path: z.string(),
    }),
  ),
});
const upstreamVersionsSchema = z.record(
  z.string(),
  z.object({ repo: z.string(), hash: z.string(), preview: z.boolean().optional() }),
);
const rustNoticesSchema = z.object({
  /** The upstream files with the notices of each crate version or component. */
  files: z.record(z.string(), z.array(z.string()).min(1)),
  /** The lines of each text, and the upstream files that have this text. */
  texts: z.array(z.object({ sources: z.array(z.string()), text: z.array(z.string()) })),
});

export type RustNotices = z.infer<typeof rustNoticesSchema>;

/** Linked code that is not in Cargo's dependency graph. */
export interface Component {
  label: string;
  version?: string;
  license: string;
  sourceUrl: string;
}

export interface LinkedCrate {
  /** Name and version, for example `napi 3.17.0`. */
  label: string;
  license: string;
  repository: string | null;
  sourceUrl: string;
  dir: string;
  /** License texts in the crate source. Some crates have none. */
  texts: Array<string>;
}

export const repoRoot = join(import.meta.dirname, '..', '..');
export const rustNoticesPath = join(import.meta.dirname, 'rust-notices.json');
export const LICENSE_NAME_RE =
  /^(?:third-party-)?(?:licen[sc]e|copying|copyright|notice|unlicense)/i;
const SOURCE_FILE_RE = /\.(?:c|h|pm|rs|ya?ml)$/i;
// Files in these directories are not compiled into the library.
const SKIPPED_DIRS = new Set([
  '.git',
  'assets',
  'benches',
  'examples',
  'node_modules',
  'target',
  'tests',
]);

export const upstreamVersions = upstreamVersionsSchema.parse(
  JSON.parse(readFileSync(join(repoRoot, 'packages/tools/.upstream-versions.json'), 'utf8')),
);

export function run(command: string, args: Array<string>, cwd = repoRoot): string {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

export function readRustNotices(): RustNotices {
  return rustNoticesSchema.parse(JSON.parse(readFileSync(rustNoticesPath, 'utf8')));
}

/** The reviewed texts for a crate or component without a license file, and what is missing. */
export function findNotice(
  { files, texts }: RustNotices,
  label: string,
): { texts: Array<string>; missing: Array<string> } {
  if (!Object.hasOwn(files, label)) {
    return { texts: [], missing: [label] };
  }
  const found = files[label].map((file) => ({
    file,
    text: texts.find(({ sources }) => sources.includes(file))?.text.join('\n'),
  }));
  return {
    texts: found.flatMap(({ text }) => text ?? []),
    missing: found.filter(({ text }) => text === undefined).map(({ file }) => `${label} (${file})`),
  };
}

export function listComponents(packages: Array<string>, target: string): Array<Component> {
  const rustVersion = run('rustc', ['--version']).split(' ')[1];
  const components: Array<Component> = [
    {
      label: 'Rust standard library',
      version: rustVersion,
      license: 'MIT OR Apache-2.0',
      sourceUrl: `https://github.com/rust-lang/rust/blob/${rustVersion}/COPYRIGHT`,
    },
  ];
  if (target.endsWith('-musl')) {
    components.push({
      label: 'musl libc',
      license: 'MIT',
      sourceUrl: 'https://musl.libc.org',
    });
  }
  // The binding embeds these executables, which the build script of fspy downloads.
  if (target.endsWith('-apple-darwin') && packages.includes('vite-plus-cli')) {
    components.push(
      {
        label: 'uutils coreutils',
        license: 'MIT',
        sourceUrl: 'https://github.com/uutils/coreutils',
      },
      {
        label: 'Oils for Unix',
        license: 'Apache-2.0',
        sourceUrl: 'https://github.com/oils-for-unix/oils',
      },
    );
  }
  return components;
}

/** License files of a crate, including those of bundled C and C++ sources such as mimalloc. */
function findLicenseFiles(dir: string): Array<string> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return SKIPPED_DIRS.has(entry.name) ? [] : findLicenseFiles(path);
    }
    const isLicense =
      LICENSE_NAME_RE.test(entry.name) || /^\.?licenses$/i.test(basename(dirname(path)));
    return isLicense && !SOURCE_FILE_RE.test(entry.name) ? [path] : [];
  });
}

/** Git and vendored crates can keep their license files in a parent directory. */
function findParentLicenseFiles(crateDir: string, repositoryDir: string): Array<string> {
  if (crateDir === repositoryDir) {
    return [];
  }
  const parent = dirname(crateDir);
  const files = readdirSync(parent)
    .filter((name) => LICENSE_NAME_RE.test(name))
    .map((name) => join(parent, name));
  return [...files, ...findParentLicenseFiles(parent, repositoryDir)];
}

function findRepositoryDir(dir: string): string {
  return existsSync(join(dir, '.git')) ? dir : findRepositoryDir(dirname(dir));
}

/** Drop the texts of alternative licenses that Vite+ does not use. */
export function selectTexts(license: string, texts: Array<string>): Array<string> {
  const usesMit =
    /\bMIT\b/.test(license) &&
    !license.includes(' AND ') &&
    texts.some((text) => text.includes('Permission is hereby granted, free of charge'));
  return texts.filter(
    (text) =>
      !/^\s*GNU GENERAL PUBLIC LICENSE/i.test(text) &&
      !(usesMit && /^\s*Apache License/i.test(text)),
  );
}

/**
 * The commit that a git or vendored crate comes from. The manifests of vendored crates inherit
 * the Vite+ repository from the root workspace, so their `repository` field is not usable.
 */
function commitUrl(source: string | null, crateDir: string, repositoryDir: string): string {
  // "git+https://github.com/voidzero-dev/vite-task.git?tag=<tag>#<commit>"
  const [, repo, hash] = /^git\+([^?#]+)[^#]*#(\w+)$/.exec(source ?? '') ?? [];
  const upstream = repo ? { repo, hash } : upstreamVersions[basename(repositoryDir)];
  if (!upstream) {
    throw new Error(`No upstream commit for ${crateDir}`);
  }
  const path = relative(repositoryDir, crateDir).replaceAll('\\', '/');
  return `${upstream.repo.replace(/\.git$/, '')}/tree/${upstream.hash}/${path}`.replace(/\/$/, '');
}

/** The third-party crates that Cargo links into the packages for one target. */
export function listLinkedCrates(packages: Array<string>, target: string): Array<LinkedCrate> {
  const linkedCrates = new Set(
    run('cargo', [
      'tree',
      '--locked',
      '--all-features',
      ...packages.flatMap((name) => ['--package', name]),
      '--target',
      target,
      '--edges',
      'normal,no-proc-macro',
      '--prefix',
      'none',
      '--format',
      '{p}',
    ])
      .split('\n')
      .filter(Boolean)
      // "name v1.2.3 (source)"
      .map((line) => line.split(' ', 2).join(' ')),
  );
  const metadata = cargoMetadataSchema.parse(
    JSON.parse(
      run('cargo', [
        'metadata',
        '--locked',
        '--all-features',
        '--filter-platform',
        target,
        '--format-version',
        '1',
      ]),
    ),
  );

  return [...linkedCrates].toSorted().flatMap((linkedCrate) => {
    const matches = metadata.packages.filter(
      (pkg) => `${pkg.name} v${pkg.version}` === linkedCrate,
    );
    if (matches.length !== 1) {
      throw new Error(`Expected one Cargo package for "${linkedCrate}", found ${matches.length}`);
    }
    const [{ name, version, license, repository, source, manifest_path }] = matches;
    const label = `${name} ${version}`;
    const dir = dirname(manifest_path);
    const isPublished = source?.startsWith('registry+') ?? false;
    const repositoryDir = isPublished ? dir : findRepositoryDir(dir);
    if (repositoryDir === repoRoot) {
      // The Vite+ license covers the crates of this repository.
      return [];
    }
    if (!license) {
      throw new Error(`${label} has no license field`);
    }
    const files = [...findLicenseFiles(dir), ...findParentLicenseFiles(dir, repositoryDir)];
    return {
      label,
      license,
      repository,
      sourceUrl: isPublished
        ? `https://crates.io/crates/${name}/${version}`
        : commitUrl(source, dir, repositoryDir),
      dir,
      texts: selectTexts(
        license,
        files.map((file) => readFileSync(file, 'utf8')),
      ),
    };
  });
}
