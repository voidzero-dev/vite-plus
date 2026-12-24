import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

import { z } from 'zod';

// Writes the LICENSE file for native binaries: the Vite+ license, the crates that Cargo links for
// one target, and their license texts. The release build runs it once per artifact, for example:
//   node packages/cli/generate-rust-license.ts --target aarch64-apple-darwin -p vp_global_cli --output LICENSE

const cargoMetadataSchema = z.object({
  packages: z.array(
    z.object({
      name: z.string(),
      version: z.string(),
      license: z.string().nullable(),
      authors: z.array(z.string()),
      repository: z.string().nullable(),
      source: z.string().nullable(),
      manifest_path: z.string(),
    }),
  ),
});

const repoRoot = join(import.meta.dirname, '..', '..');
const LICENSE_NAME_RE = /^(?:third-party-)?(?:licen[sc]e|copying|copyright|notice|unlicense)/i;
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

const { values: options } = parseArgs({
  options: {
    target: { type: 'string' },
    package: { type: 'string', short: 'p', multiple: true },
    output: { type: 'string' },
  },
});
const { target, package: packages, output } = options;
if (!target || !packages || !output) {
  throw new Error(
    'Usage: generate-rust-license.ts --target <triple> -p <crate>... --output <path>',
  );
}

function run(command: string, args: Array<string>): string {
  return execFileSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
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

const toolchainLicenses = join(
  run('rustc', ['--print', 'sysroot']).trim(),
  'share/doc/rust/licenses',
);

function standardText(license: string, copyright: string): string {
  // "MIT/Apache-2.0" is the old form of "MIT OR Apache-2.0".
  const id = ['MIT', 'Apache-2.0'].find((name) => license.split(/[ /()]+/).includes(name));
  if (!id) {
    throw new Error(`No standard text for the license "${license}" (${copyright})`);
  }
  const text = readFileSync(join(toolchainLicenses, `${id}.txt`), 'utf8');
  return id === 'MIT'
    ? text.replace('<year> <copyright holders>', () => copyright)
    : `Copyright ${copyright}\n\n${text}`;
}

/** Drop the texts of alternative licenses that Vite+ does not use. */
function selectTexts(license: string, texts: Array<string>): Array<string> {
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

const crateLines: Array<string> = [];
const textsByContent = new Map<string, { text: string; usedBy: Array<string> }>();

function addText(content: string, usedBy: string) {
  const text = content
    .replaceAll('\r\n', '\n')
    .replaceAll(/[ \t]+$/gm, '')
    .replace(/^\n+/, '')
    .trimEnd();
  // Copies of the same license often differ only in line breaks and indentation.
  const key = text.replaceAll(/\s+/g, ' ').trim();
  const entry = textsByContent.get(key) ?? { text, usedBy: [] };
  textsByContent.set(key, entry);
  if (!entry.usedBy.includes(usedBy)) {
    entry.usedBy.push(usedBy);
  }
}

for (const linkedCrate of [...linkedCrates].toSorted()) {
  const matches = metadata.packages.filter((pkg) => `${pkg.name} v${pkg.version}` === linkedCrate);
  if (matches.length !== 1) {
    throw new Error(`Expected one Cargo package for "${linkedCrate}", found ${matches.length}`);
  }
  const [pkg] = matches;
  const label = `${pkg.name} ${pkg.version}`;
  const crateDir = dirname(pkg.manifest_path);
  const isPublished = pkg.source?.startsWith('registry+') ?? false;
  const repositoryDir = isPublished ? crateDir : findRepositoryDir(crateDir);
  if (repositoryDir === repoRoot) {
    // The Vite+ license covers the crates of this repository.
    continue;
  }
  if (!pkg.license) {
    throw new Error(`${label} has no license field`);
  }

  const files = [...findLicenseFiles(crateDir), ...findParentLicenseFiles(crateDir, repositoryDir)];
  const texts = selectTexts(
    pkg.license,
    files.map((file) => readFileSync(file, 'utf8')),
  );
  if (texts.length === 0) {
    const authors = pkg.authors.map((author) => author.replace(/ *<.*>/, '')).join(', ');
    texts.push(standardText(pkg.license, authors || `The ${pkg.name} authors`));
  }
  for (const text of texts) {
    addText(text, label);
  }

  const source = isPublished
    ? `https://crates.io/crates/${pkg.name}/${pkg.version}`
    : (pkg.repository ?? pkg.source?.replaceAll(/^git\+|[?#].*$/g, '') ?? '');
  crateLines.push(`- ${label} (${pkg.license}) ${source}`.trimEnd());
}

/** Add a component that is not in Cargo's dependency graph. */
function addComponent(name: string, license: string, url: string, copyright: string) {
  crateLines.push(`- ${name} (${license}) ${url}`);
  addText(standardText(license, copyright), name);
}

const rustVersion = run('rustc', ['--version']).split(' ')[1];
addComponent(
  `Rust standard library ${rustVersion}`,
  'MIT OR Apache-2.0',
  `https://github.com/rust-lang/rust/blob/${rustVersion}/COPYRIGHT`,
  'The Rust Project Developers (see https://thanks.rust-lang.org)',
);
if (target.endsWith('-musl')) {
  addComponent('musl libc', 'MIT', 'https://musl.libc.org', '2005-2020 Rich Felker, et al.');
}
// The binding embeds these executables, which the build script of fspy downloads.
if (target.endsWith('-apple-darwin') && packages.includes('vite-plus-cli')) {
  addComponent(
    'uutils coreutils',
    'MIT',
    'https://github.com/uutils/coreutils',
    'uutils developers',
  );
  addComponent(
    'Oils for Unix',
    'Apache-2.0',
    'https://github.com/oils-for-unix/oils',
    'The Oils for Unix authors',
  );
}

const licenseTexts = Array.from(
  textsByContent.values(),
  ({ text, usedBy }) => `## ${usedBy.join(', ')}\n\n${text}\n`,
);
writeFileSync(
  output,
  `# Vite+ license

Vite+ is released under the MIT license:

${readFileSync(join(repoRoot, 'LICENSE'), 'utf8').trimEnd()}

# Linked Rust crates

The native binaries for ${target} contain code from the crates and components below. If a crate has no license file, this file gives the standard license text with the authors from its manifest.

${crateLines.join('\n')}

# License texts

${licenseTexts.join('\n---------------------------------------\n\n')}`,
);
// eslint-disable-next-line no-console
console.log(`Wrote ${crateLines.length} entries and ${licenseTexts.length} texts to ${output}`);
