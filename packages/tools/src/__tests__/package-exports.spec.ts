import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { globSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

import type { JsonObject, JsonValue } from '../../../cli/src/utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../../../cli/src/utils/json-value.ts';
import { readPackageManifest } from '../package-manifest.ts';

const packagesDir = path.resolve(import.meta.dirname, '../../..');
const packages = globSync('*/package.json', { cwd: packagesDir })
  .map((file) => {
    const manifest = readPackageManifest(path.join(packagesDir, file));
    return { name: manifest.name, manifest, dir: path.join(packagesDir, path.dirname(file)) };
  })
  .filter(({ manifest }) => !manifest.private);

function packedFiles(dir: string): Array<string> {
  const output = execSync('pnpm pack --dry-run --json', {
    cwd: dir,
    encoding: 'utf8',
  });
  const { files } = parseJsonObject(output);
  assert(Array.isArray(files), 'Expected pnpm pack to list the files it would publish');
  return files.map((file) => {
    assert(isObjectValue(file) && typeof file.path === 'string');
    return file.path;
  });
}

function* targets(
  value: JsonValue | undefined,
  keys: Array<string>,
): Generator<[Array<string>, string]> {
  if (typeof value === 'string') {
    yield [keys, value];
  } else if (value !== undefined && value !== null) {
    assert(typeof value === 'object', 'Invalid entry point at ' + keys.join(' → '));
    for (const [key, child] of Object.entries(value)) {
      yield* targets(child, [...keys, key]);
    }
  }
}

function matchingExportKey(exportKeys: Array<string>, subpath: string) {
  if (exportKeys.includes(subpath)) {
    return subpath;
  }
  // Node prefers the longest prefix, then the longest suffix, even for null targets.
  return exportKeys
    .filter((key) => {
      const parts = key.split('*');
      return (
        parts.length === 2 &&
        subpath.length >= key.length &&
        subpath.startsWith(parts[0]) &&
        subpath.endsWith(parts[1])
      );
    })
    .toSorted((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)[0];
}

function matchesFile(
  files: Array<string>,
  target: string,
  keys: Array<string>,
  exportKeys: Array<string>,
): boolean {
  const [field, key, mapping] = keys;
  const wildcard =
    (field === 'exports' && key?.includes('*')) ||
    (field === 'typesVersions' && mapping?.includes('*'));
  if (!wildcard || !target.includes('*')) {
    return files.includes(target);
  }
  // A subpath pattern substitutes the same string (including slashes) for each '*'.
  const [prefix, ...suffixes] = target
    .split('*')
    .map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`));
  const pattern = new RegExp(
    '^' + prefix + '(?<subpath>.+)' + suffixes.join(String.raw`\k<subpath>`) + '$',
  );
  return files.some((file) => {
    const capture = pattern.exec(file)?.groups?.subpath;
    if (!capture) {
      return false;
    }
    if (field === 'typesVersions') {
      return true;
    }
    const subpath = key.replace('*', () => capture);
    return matchingExportKey(exportKeys, subpath) === key;
  });
}

function missingTargets(manifest: JsonObject, files: Array<string>): Array<string> {
  const missing: Array<string> = [];
  const exportKeys = isObjectValue(manifest.exports) ? Object.keys(manifest.exports) : [];
  for (const field of ['exports', 'main', 'module', 'types', 'typings', 'typesVersions', 'bin']) {
    for (const [keys, target] of targets(manifest[field], [field])) {
      const file = target.replace(/^\.\//, '');
      const candidates = [file];
      // TypeScript also resolves extensionless typesVersions mappings as files or directories.
      if (field === 'typesVersions' && !path.posix.extname(file)) {
        candidates.push(file + '.d.ts', file + '/index.d.ts');
      }
      if (
        (field === 'exports' && !target.startsWith('./')) ||
        !candidates.some((candidate) => matchesFile(files, candidate, keys, exportKeys))
      ) {
        missing.push([...keys, target].join(' → '));
      }
    }
  }
  return missing;
}

it.each(packages)('$name ships its declared entry points', ({ manifest, dir }) => {
  expect(missingTargets(manifest, packedFiles(dir))).toEqual([]);
});

it.each(['./types/internal/*', './types/*Options.d.ts', './types/internal/devtoolsOptions.d.ts'])(
  'requires a public file for ./types/* when %s blocks the only match',
  (blocked) => {
    const manifest = {
      exports: {
        './types/*': { types: './dist/vite/types/*' },
        [blocked]: null,
      },
    };
    const files = ['dist/vite/types/internal/devtoolsOptions.d.ts'];
    expect(missingTargets(manifest, files)).toEqual([
      'exports → ./types/* → types → ./dist/vite/types/*',
    ]);
    expect(missingTargets(manifest, [...files, 'dist/vite/types/importMeta.d.ts'])).toEqual([]);
  },
);

it('detects a stale typesVersions path even when the runtime export exists (#3647)', () => {
  const manifest = {
    exports: { './module-runner': './dist/vite/node/module-runner.js' },
    typesVersions: { '*': { 'module-runner': ['dist/node/module-runner.d.ts'] } },
  };
  const files = ['dist/vite/node/module-runner.js', 'dist/vite/node/module-runner.d.ts'];
  expect(missingTargets(manifest, files)).toEqual([
    'typesVersions → * → module-runner → 0 → dist/node/module-runner.d.ts',
  ]);
});
