import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { compare, isValid, isValidRange, satisfies } from 'verkit';

import type { Inventory } from './report.ts';
import { previewAdvisories, readInventory } from './report.ts';

interface Advisory {
  type: string;
  ghsa_id: string;
  published_at: string | null;
  withdrawn_at: string | null;
  vulnerabilities: Array<{
    package: { ecosystem: string; name: string };
    vulnerable_version_range: string;
    first_patched_version: string | null;
  }>;
}

interface GitHub {
  paginate(
    route: 'GET /advisories',
    options: Record<string, string | boolean | number>,
  ): Promise<Array<Advisory>>;
}

interface Notice {
  range: string;
  fixed: string | null;
  id: string;
}

interface Update {
  fixed: string | null;
  ids: Array<string>;
}

// The global advisories API accepts comma-separated package@version pairs.
// Bound the encoded URL as well as the number of packages per request.
function* batches(inventory: Inventory): Generator<Inventory> {
  let batch: Inventory = new Map();
  let length = 0;
  for (const [id, component] of inventory) {
    const size = encodeURIComponent(id + ',').length;
    if (length + size > 3500 || batch.size === 1000) {
      yield batch;
      batch = new Map();
      length = 0;
    }
    batch.set(id, component);
    length += size;
  }
  if (batch.size) {
    yield batch;
  }
}

function publishedNotices(advisories: Array<Advisory>): Map<string, Array<Notice>> {
  const notices = new Map<string, Array<Notice>>();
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
      const entries = notices.get(name) ?? [];
      entries.push({ range, fixed, id: advisory.ghsa_id });
      notices.set(name, entries);
    }
  }
  return notices;
}

function suggestedUpdate(version: string, entries: Array<Notice>): Update | null {
  // A response can cover multiple packages and several version ranges.
  const applicable = entries.filter(({ range }) => satisfies(version, range));
  if (!applicable.length) {
    return null;
  }

  const ids = [...new Set(applicable.map((entry) => entry.id))].toSorted((a, b) =>
    a.localeCompare(b),
  );
  const candidates = applicable.map((entry) => entry.fixed);
  if (!candidates.every((candidate) => candidate !== null)) {
    return { fixed: null, ids };
  }

  // A fix for one notice can still fall within another reported range.
  const fixed = candidates
    .toSorted(compare)
    .find(
      (candidate) =>
        compare(candidate, version) > 0 &&
        entries.every(({ range }) => !satisfies(candidate, range)),
    );
  return { fixed: fixed ?? null, ids };
}

export async function reportBundledUpdates(github: GitHub, directory: string): Promise<string> {
  const inventory = await readInventory(directory);
  const updates: Record<string, Update | null> = {};
  for (const batch of batches(inventory)) {
    const advisories = await github.paginate('GET /advisories', {
      type: 'reviewed',
      ecosystem: 'npm',
      is_withdrawn: false,
      affects: [...batch.keys()].join(','),
      per_page: 100,
    });
    const notices = publishedNotices(advisories);
    for (const [id, { name, version }] of batch) {
      updates[id] = suggestedUpdate(version, notices.get(name) ?? []);
    }
  }

  // Write only after all requests succeed. The preview comment reads the
  // same results as the build summary, without a second API request.
  await writeFile(join(directory, 'updates.json'), JSON.stringify(updates, null, 2) + '\n');
  return previewAdvisories(directory);
}
