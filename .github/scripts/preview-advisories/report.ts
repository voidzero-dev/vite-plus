/// <reference lib="es2023.array" />
/// <reference types="node" />

import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { JsonObject, JsonValue } from '../../../packages/cli/src/utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../../../packages/cli/src/utils/json-value.ts';

interface Component {
  name: string;
  version: string;
  packages: Set<string>;
}

export type Inventory = Map<string, Component>;

const packageNames = new Map([
  ['cli', 'CLI'],
  ['core', 'Core'],
  ['prompts', 'Prompts'],
]);

// The registration workflow runs on the default branch. Only read bounded
// JSON data from the preview artifact, never code or pre-rendered Markdown.
async function readReport(path: string): Promise<JsonObject> {
  const info = await lstat(path);
  if (!info.isFile() || info.size > 2 * 1024 * 1024) {
    throw new Error('Invalid preview report file');
  }
  return parseJsonObject(await readFile(path, 'utf8'));
}

const versionPattern = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;

function parseComponent(id: string): Component {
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
  return { name, version, packages: new Set() };
}

// report.json contains the component IDs read back from the final CycloneDX files.
export async function readInventory(directory: string): Promise<Inventory> {
  const { changed, results } = await readReport(join(directory, 'report.json'));
  if (!Array.isArray(changed) || changed.length || !Array.isArray(results)) {
    throw new Error('Cannot verify the inventory against the preview build');
  }
  const inventory: Inventory = new Map();
  const remaining = new Map(packageNames);
  for (const result of results) {
    if (!isObjectValue(result) || typeof result.pkg !== 'string') {
      throw new Error('Invalid preview package');
    }
    const { pkg, components } = result;
    const label = remaining.get(pkg);
    if (!label || !Array.isArray(components) || components.length > 5000) {
      throw new Error('Invalid preview package');
    }
    remaining.delete(pkg);
    for (const id of components) {
      if (typeof id !== 'string' || id.length > 320) {
        throw new Error('Invalid component ID');
      }
      const component = inventory.get(id) ?? parseComponent(id);
      component.packages.add(label);
      inventory.set(id, component);
    }
  }
  if (remaining.size || !inventory.size) {
    throw new Error('Incomplete preview inventory');
  }
  return inventory;
}

function updateRow({ name, version, packages }: Component, update: JsonValue | undefined): string {
  if (!isObjectValue(update)) {
    throw new Error('Invalid dependency update');
  }
  const { fixed, ids } = update;
  const validFix =
    fixed === null ||
    (typeof fixed === 'string' && fixed.length <= 256 && versionPattern.test(fixed));
  const validIds =
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.every(
      (id): id is string =>
        typeof id === 'string' && /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/.test(id),
    );
  if (!validFix || !validIds) {
    throw new Error('Invalid dependency update');
  }
  const fix = fixed === null ? 'No confirmed fix' : `\`${fixed}\``;
  const links = ids.map((id) => `[${id}](https://github.com/advisories/${id})`);
  return `| \`${name}\` | \`${version}\` | ${fix} | ${[...packages].join(', ')} | ${links.join(', ')} |`;
}

export async function previewAdvisories(directory: string): Promise<string> {
  const inventory = await readInventory(directory);
  const updates = await readReport(join(directory, 'updates.json'));
  const rows = [];
  for (const [id, component] of inventory) {
    // Only an explicit null means that the lookup found no published notice.
    // Missing results must not look like a successful check.
    if (!Object.hasOwn(updates, id)) {
      throw new Error('Incomplete dependency update report');
    }
    if (updates[id] !== null) {
      rows.push(updateRow(component, updates[id]));
    }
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
