// Run with node to regenerate the tarball and metadata of the fake create-vite.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createTarball } from '../../registry/archive.mjs';

const root = import.meta.dirname;
const pkg = { name: 'create-vite', version: '1.0.0', bin: { 'create-vite': 'create-vite.cjs' } };
const tarball = createTarball([
  { name: 'package/package.json', contents: Buffer.from(JSON.stringify(pkg)), mode: 0o644 },
  {
    name: 'package/create-vite.cjs',
    contents: readFileSync(path.join(root, 'create-vite.cjs')),
    mode: 0o755,
  },
]);
const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
const dist = { tarball: '{REGISTRY}/create-vite/-/create-vite-1.0.0.tgz', integrity };
const metadata = {
  name: pkg.name,
  'dist-tags': { latest: pkg.version },
  versions: { [pkg.version]: { ...pkg, dist } },
};
mkdirSync(path.join(root, 'tarballs'), { recursive: true });
writeFileSync(path.join(root, 'tarballs/create-vite-1.0.0.tgz'), tarball);
writeFileSync(
  path.join(root, 'mock-manifest.json'),
  `${JSON.stringify({ [pkg.name]: metadata }, null, 2)}\n`,
);
