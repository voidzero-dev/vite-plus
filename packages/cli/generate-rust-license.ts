import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import {
  listLinkedCrates,
  readRustNotices,
  repoRoot,
  run,
  upstreamVersions,
} from './rust-crates.ts';

// Writes the LICENSE file for native binaries: the Vite+ license, the crates that Cargo links for
// one target, and their license texts. The release build runs it once per artifact, for example:
//   node packages/cli/generate-rust-license.ts --target aarch64-apple-darwin -p vp_global_cli --output LICENSE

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

const toolchainLicenses = join(
  run('rustc', ['--print', 'sysroot']).trim(),
  'share/doc/rust/licenses',
);

/** The text of a license without a copyright line. */
function standardText(license: string, label: string): string {
  // "MIT/Apache-2.0" is the old form of "MIT OR Apache-2.0".
  const id = ['MIT', 'Apache-2.0'].find((name) => license.split(/[ /()]+/).includes(name));
  if (!id) {
    throw new Error(`No standard text for the license "${license}" of ${label}`);
  }
  return readFileSync(join(toolchainLicenses, `${id}.txt`), 'utf8').replace(
    /^Copyright \(c\) <year> .*\n+/m,
    '',
  );
}

const lines: Array<string> = [];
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

const notices = readRustNotices();
const withoutNotice: Array<string> = [];

/** Add the reviewed notice of code that ships without a license file. */
function addNotice(label: string, license: string, sourceUrl: string) {
  const texts = notices
    .filter(({ sources }) => label in sources)
    .map(({ text }) => text.join('\n'));
  if (texts.length === 0) {
    // Nightly builds use unreleased crates, and nobody reviews their notices.
    if (!upstreamVersions.rolldown?.preview) {
      withoutNotice.push(label);
      return;
    }
    texts.push(`This nightly build has no reviewed copyright notice. See ${sourceUrl}`);
  }
  if (!texts.some((text) => /Permission is hereby granted|TERMS AND CONDITIONS/.test(text))) {
    texts.push(standardText(license, label));
  }
  for (const text of texts) {
    addText(text, label);
  }
}

for (const { label, license, sourceUrl, texts } of listLinkedCrates(packages, target)) {
  lines.push(`- ${label} (${license}) ${sourceUrl}`);
  if (texts.length === 0) {
    addNotice(label, license, sourceUrl);
  }
  for (const text of texts) {
    addText(text, label);
  }
}

/** Add a component that is not in Cargo's dependency graph. */
function addComponent(name: string, version: string, license: string, url: string) {
  lines.push(`- ${[name, version].filter(Boolean).join(' ')} (${license}) ${url}`);
  addNotice(name, license, url);
}

const rustVersion = run('rustc', ['--version']).split(' ')[1];
addComponent(
  'Rust standard library',
  rustVersion,
  'MIT OR Apache-2.0',
  `https://github.com/rust-lang/rust/blob/${rustVersion}/COPYRIGHT`,
);
if (target.endsWith('-musl')) {
  addComponent('musl libc', '', 'MIT', 'https://musl.libc.org');
}
// The binding embeds these executables, which the build script of fspy downloads.
if (target.endsWith('-apple-darwin') && packages.includes('vite-plus-cli')) {
  addComponent('uutils coreutils', '', 'MIT', 'https://github.com/uutils/coreutils');
  addComponent('Oils for Unix', '', 'Apache-2.0', 'https://github.com/oils-for-unix/oils');
}

if (withoutNotice.length > 0) {
  throw new Error(
    `rust-notices.json has no notice for: ${withoutNotice.join(', ')}. ` +
      'Run "node packages/cli/update-rust-notices.ts" and review the diff.',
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

The native binaries for ${target} contain code from the crates and components below. If a crate has no license file, this file gives the notice from its source repository.

${lines.join('\n')}

# License texts

${licenseTexts.join('\n---------------------------------------\n\n')}`,
);
// eslint-disable-next-line no-console
console.log(`Wrote ${lines.length} entries and ${licenseTexts.length} texts to ${output}`);
