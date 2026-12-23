// Run with node to regenerate the tarballs and the metadata of this fixture's templates.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createTarball } from '../../registry/archive.mjs';

const root = import.meta.dirname;
const version = '1.0.0';
const json = (value) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
// Fixed releases of the package managers that `vp create` resolves from `latest`.
const manifest = {
  'npm/latest': { name: 'npm', version: '11.11.0' },
  'pnpm/latest': { name: 'pnpm', version: '10.18.0' },
};

function pack(pkg, files) {
  const file = `${path.posix.basename(pkg.name)}-${version}.tgz`;
  const tarball = createTarball(
    Object.entries({ 'package.json': json(pkg), ...files }).map(([name, contents]) => ({
      name: `package/${name}`,
      contents,
      mode: name.endsWith('.cjs') ? 0o755 : 0o644,
    })),
  );
  mkdirSync(path.join(root, 'tarballs'), { recursive: true });
  writeFileSync(path.join(root, 'tarballs', file), tarball);
  const dist = {
    tarball: `{REGISTRY}/${pkg.name}/-/${file}`,
    integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}`,
  };
  manifest[pkg.name] = {
    name: pkg.name,
    'dist-tags': { latest: version },
    versions: { [version]: { ...pkg, dist } },
  };
}

const cli = 'create-vp-test-package-manager';
pack(
  { name: cli, version, bin: { [cli]: 'index.cjs' } },
  { 'index.cjs': readFileSync(path.join(root, 'template/index.cjs')) },
);

const project = {
  name: 'template',
  private: true,
  packageManager: 'pnpm@10.18.0',
  devDependencies: { vite: '^7.0.0' },
};
pack(
  {
    name: '@declared/create',
    version,
    createConfig: {
      templates: [
        { name: 'app', description: 'Application', template: './app' },
        { name: 'mono', description: 'Monorepo', template: './mono', monorepo: true },
      ],
    },
  },
  {
    'app/package.json': json(project),
    'mono/package.json': json(project),
    'mono/pnpm-workspace.yaml': Buffer.from('packages:\n  - packages/*\n'),
  },
);

writeFileSync(path.join(root, 'mock-manifest.json'), json(manifest));
