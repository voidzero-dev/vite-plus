import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isObjectValue } from '../utils/json-value.ts';
import { readJsonFile } from '../utils/json.ts';

const cliPkgDir = path.resolve(import.meta.dirname, '../..');
const distDir = path.join(cliPkgDir, 'dist');

/** The peer dependencies that a project can leave out. */
function optionalPeers(): Array<string> {
  const meta = readJsonFile(path.join(cliPkgDir, 'package.json')).peerDependenciesMeta;
  return Object.entries(isObjectValue(meta) ? meta : {})
    .filter(([, value]) => isObjectValue(value) && value.optional === true)
    .map(([name]) => name);
}

/** The module specifiers that `declarations` imports or re-exports. */
function importedSpecifiers(declarations: string): Array<string> {
  const specifiers = declarations.matchAll(
    /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])([^"']+)\1/g,
  );
  return Array.from(specifiers, (match) => match[2]);
}

describe('published declarations', () => {
  // TypeScript loads these files for every project that imports `vite-plus`,
  // and reports an import of a package that the project does not have when
  // `skipLibCheck` is off. The `dist/test` shims are separate: each one is the
  // entry of the package it re-exports.
  it('do not import an optional peer dependency', () => {
    const peers = optionalPeers();
    expect(peers).toContain('varlock');
    const files = fs.readdirSync(distDir).filter((file) => /\.d\.[cm]?ts$/.test(file));
    expect(files).toContain('index.d.ts');
    const imports = files.flatMap((file) =>
      importedSpecifiers(fs.readFileSync(path.join(distDir, file), 'utf8'))
        .filter((specifier) =>
          peers.some((peer) => specifier === peer || specifier.startsWith(`${peer}/`)),
        )
        .map((specifier) => `${file} imports ${specifier}`),
    );
    expect(imports).toEqual([]);
  });
});
