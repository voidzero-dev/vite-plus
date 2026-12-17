import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { compare, isValid, isValidRange, satisfies } from 'verkit';

import { previewAdvisories, readInventory } from './report.mjs';

// The global advisories API accepts comma-separated package@version pairs.
// Bound the encoded URL as well as the number of packages per request.
function* batches(components) {
  let batch = [];
  let length = 0;
  for (const component of components) {
    const size = encodeURIComponent(component + ',').length;
    if (length + size > 3500 || batch.length === 1000) {
      yield batch;
      batch = [];
      length = 0;
    }
    batch.push(component);
    length += size;
  }
  if (batch.length) {
    yield batch;
  }
}

function publishedUpdates(advisories) {
  const updates = new Map();
  for (const advisory of advisories) {
    if (advisory.type !== 'reviewed' || !advisory.published_at || advisory.withdrawn_at) {
      continue;
    }
    for (const notice of advisory.vulnerabilities) {
      if (notice.package.ecosystem !== 'npm') {
        continue;
      }
      const { name } = notice.package;
      const range = notice.vulnerable_version_range.replaceAll(',', ' ');
      const fixed = notice.first_patched_version;
      if (!isValidRange(range) || (fixed !== null && !isValid(fixed))) {
        throw new Error('Invalid public advisory metadata');
      }
      const entries = updates.get(name) ?? [];
      entries.push({ range, fixed, id: advisory.ghsa_id });
      updates.set(name, entries);
    }
  }
  return updates;
}

function suggestedUpdate(version, entries) {
  // A response can cover multiple packages and several version ranges.
  const applicable = entries.filter(({ range }) => satisfies(version, range));
  if (!applicable.length) {
    return null;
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
    : null;
  const ids = [...new Set(applicable.map((entry) => entry.id))].toSorted((a, b) =>
    a.localeCompare(b),
  );
  return { fixed: fixed ?? null, ids };
}

export async function reportBundledUpdates(github, directory) {
  const inventory = await readInventory(directory);
  const updates = {};
  for (const batch of batches(inventory.keys())) {
    const advisories = await github.paginate('GET /advisories', {
      type: 'reviewed',
      ecosystem: 'npm',
      is_withdrawn: false,
      affects: batch.join(','),
      per_page: 100,
    });
    const notices = publishedUpdates(advisories);
    for (const component of batch) {
      const { name, version } = inventory.get(component);
      updates[component] = suggestedUpdate(version, notices.get(name) ?? []);
    }
  }

  // Write only after all requests succeed. The preview comment reads the
  // same results as the build summary, without a second API request.
  await writeFile(join(directory, 'updates.json'), JSON.stringify(updates, null, 2) + '\n');
  return previewAdvisories(directory);
}
