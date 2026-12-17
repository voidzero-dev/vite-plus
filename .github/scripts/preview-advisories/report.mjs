import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const packageNames = new Map([
  ['cli', 'CLI'],
  ['core', 'Core'],
  ['prompts', 'Prompts'],
]);

// The registration workflow runs on the default branch. Only read bounded
// JSON data from the preview artifact, never code or pre-rendered Markdown.
async function readReport(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > 2 * 1024 * 1024) {
    throw new Error('Invalid preview report file');
  }
  return JSON.parse(await readFile(path, 'utf8'));
}

const versionPattern = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;

// report.json contains the component IDs read back from the final CycloneDX files.
export async function readInventory(directory) {
  const { changed, results } = await readReport(join(directory, 'report.json'));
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
        !versionPattern.test(version)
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

export async function previewAdvisories(directory) {
  const inventory = await readInventory(directory);
  const updates = await readReport(join(directory, 'updates.json'));
  const rows = [];
  for (const [component, { name, version, packages }] of inventory) {
    // Only an explicit null means that the lookup found no published notice.
    // Missing results must not look like a successful check.
    if (!Object.hasOwn(updates, component)) {
      throw new Error('Incomplete dependency update report');
    }
    if (updates[component] === null) {
      continue;
    }
    const { fixed, ids } = updates[component];
    if (
      (fixed !== null &&
        (typeof fixed !== 'string' || fixed.length > 256 || !versionPattern.test(fixed))) ||
      !Array.isArray(ids) ||
      !ids.length ||
      !ids.every(
        (id) => typeof id === 'string' && /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/.test(id),
      )
    ) {
      throw new Error('Invalid dependency update');
    }
    const links = ids.map((id) => `[${id}](https://github.com/advisories/${id})`);
    rows.push(
      `| \`${name}\` | \`${version}\` | ${fixed ? '`' + fixed + '`' : 'No confirmed fix'} | ${[...packages].join(', ')} | ${links.join(', ')} |`,
    );
  }
  const heading = '### Bundled dependency updates';
  const coverage = `Checked ${inventory.size} bundled npm package versions against the [GitHub Advisory Database](https://github.com/advisories).`;
  if (!rows.length) {
    return [heading, '', 'No matching GitHub-reviewed advisories.', '', coverage].join('\n');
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
