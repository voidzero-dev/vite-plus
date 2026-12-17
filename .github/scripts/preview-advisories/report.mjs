import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { compare, isValid, isValidRange, satisfies } from 'verkit';

const packageNames = new Map([
  ['cli', 'CLI'],
  ['core', 'Core'],
  ['prompts', 'Prompts'],
]);

// report.json contains the component IDs read back from the final CycloneDX
// files. Never render Markdown or execute code from the preview artifact.
async function readInventory(directory) {
  const path = join(directory, 'report.json');
  const info = await lstat(path);
  if (!info.isFile() || info.size > 2 * 1024 * 1024) {
    throw new Error('Invalid preview report file');
  }
  const { changed, results } = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(changed) || changed.length || !Array.isArray(results)) {
    throw new Error('Cannot verify the inventory against the preview build');
  }
  const inventory = new Map();
  const remaining = new Map(packageNames);
  for (const { pkg, components } of results) {
    const label = remaining.get(pkg);
    if (!label || !Array.isArray(components) || components.length > 5000) {
      throw new Error('Invalid preview package');
    }
    remaining.delete(pkg);
    for (const id of components) {
      if (typeof id !== 'string' || id.length > 320) {
        throw new Error('Invalid component ID');
      }
      const split = id.lastIndexOf('@');
      const name = id.slice(0, split);
      const version = id.slice(split + 1);
      if (
        split < 1 ||
        !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) ||
        !/^[a-z0-9.+-]+$/i.test(version) ||
        !isValid(version)
      ) {
        throw new Error('Invalid npm component');
      }
      const component = inventory.get(id) ?? { name, version, packages: new Set() };
      component.packages.add(label);
      inventory.set(id, component);
    }
  }
  if (remaining.size || !inventory.size) {
    throw new Error('Incomplete preview inventory');
  }
  return inventory;
}

// Only relay existing repository alerts for published npm advisories. Keep
// private alert URLs, manifest paths, descriptions and dismissals out of PRs.
function publishedUpdates(alerts) {
  const updates = new Map();
  for (const { state, security_advisory: advisory, security_vulnerability: notice } of alerts) {
    if (
      state !== 'open' ||
      !advisory?.published_at ||
      advisory.withdrawn_at ||
      notice?.package?.ecosystem !== 'npm'
    ) {
      continue;
    }
    const { name } = notice.package;
    const range = notice.vulnerable_version_range.replaceAll(',', ' ');
    const fixed = notice.first_patched_version?.identifier;
    if (
      !isValidRange(range) ||
      (fixed && !isValid(fixed)) ||
      !/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/.test(advisory.ghsa_id)
    ) {
      throw new Error('Invalid public advisory metadata');
    }
    const entries = updates.get(name) ?? [];
    entries.push({ range, fixed, id: advisory.ghsa_id });
    updates.set(name, entries);
  }
  return updates;
}

export async function previewAdvisories({ directory, alerts }) {
  const inventory = await readInventory(directory);
  const updates = publishedUpdates(alerts);
  const rows = [];
  for (const { name, version, packages } of inventory.values()) {
    const entries = updates.get(name);
    if (!entries) {
      continue;
    }
    const applicable = entries.filter(({ range }) => satisfies(version, range));
    if (!applicable.length) {
      continue;
    }

    // A fix for one notice can still fall within another reported range.
    const fixed = applicable.every((entry) => entry.fixed)
      ? applicable
          .map((entry) => entry.fixed)
          .toSorted(compare)
          .find(
            (candidate) =>
              compare(candidate, version) > 0 &&
              entries.every(({ range }) => !satisfies(candidate, range)),
          )
      : undefined;
    const ids = [...new Set(applicable.map((entry) => entry.id))].toSorted((a, b) =>
      a.localeCompare(b),
    );
    const links = ids.map((id) => `[${id}](https://github.com/advisories/${id})`);
    rows.push(
      `| \`${name}\` | \`${version}\` | ${fixed ? '`' + fixed + '`' : 'No confirmed fix'} | ${[...packages].join(', ')} | ${links.join(', ')} |`,
    );
  }
  const heading = '### Bundled dependency updates';
  const coverage =
    'This report compares the preview SBOM with open npm Dependabot alerts on the default branch.';
  if (!rows.length) {
    return [heading, '', 'No matching Dependabot alerts for bundled packages.', '', coverage].join(
      '\n',
    );
  }
  const lines = [
    heading,
    '',
    '| Package | Bundled | Suggested fix | Used by | Advisory |',
    '| --- | --- | --- | --- | --- |',
  ];
  // Leave space for the binary size tables in the same sticky comment.
  let remaining = 32_000;
  for (const [i, row] of rows.toSorted().entries()) {
    remaining -= row.length + 1;
    if (remaining < 0) {
      lines.push(
        '',
        `${rows.length - i} more package versions omitted due to the comment size limit.`,
      );
      break;
    }
    lines.push(row);
  }
  return [...lines, '', coverage].join('\n');
}
