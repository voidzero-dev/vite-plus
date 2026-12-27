// Run with node to regenerate the tarballs and the metadata of this fixture's templates.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { createTarball } from '../../registry/archive.mjs';

const root = import.meta.dirname;
const json = (value) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
// Fixed releases of the package managers that `vp create` resolves from `latest`.
const manifest = {
  'npm/latest': { name: 'npm', version: '11.11.0' },
  'pnpm/latest': { name: 'pnpm', version: '10.18.0' },
  '@yarnpkg/cli-dist/latest': { name: '@yarnpkg/cli-dist', version: '4.18.1' },
};

function writeTarball(pkg, files) {
  const file = `${path.posix.basename(pkg.name)}-${pkg.version}.tgz`;
  const tarball = createTarball(
    Object.entries({ 'package.json': json(pkg), ...files }).map(([name, contents]) => ({
      name: `package/${name}`,
      contents,
      mode: name.endsWith('.cjs') ? 0o755 : 0o644,
    })),
  );
  mkdirSync(path.join(root, 'tarballs'), { recursive: true });
  writeFileSync(path.join(root, 'tarballs', file), tarball);
  return { file, sha512: createHash('sha512').update(tarball).digest() };
}

function pack(pkg, files) {
  const { file, sha512 } = writeTarball(pkg, files);
  const dist = {
    tarball: `{REGISTRY}/${pkg.name}/-/${file}`,
    integrity: `sha512-${sha512.toString('base64')}`,
  };
  manifest[pkg.name] = {
    name: pkg.name,
    'dist-tags': { latest: pkg.version },
    versions: { [pkg.version]: { ...pkg, dist } },
  };
}

// The registry gives no integrity for this pnpm, so only a hash can verify the download.
const fakePnpm = { name: 'pnpm', version: '10.99.0' };
const { sha512: fakePnpmHash } = writeTarball(fakePnpm, {
  'bin/pnpm.cjs': Buffer.from(''),
  'bin/pnpx.cjs': Buffer.from(''),
});
manifest['pnpm/10.99.0'] = fakePnpm;

const cli = 'create-vp-test-package-manager';
pack(
  { name: cli, version: '1.0.0', bin: { [cli]: 'index.cjs' } },
  { 'index.cjs': readFileSync(path.join(root, 'template/index.cjs')) },
);

const project = {
  name: 'template',
  private: true,
  packageManager: 'pnpm@10.18.0',
  devDependencies: { vite: '^7.0.0' },
};
const hash = `pnpm@${fakePnpm.version}+sha512.${fakePnpmHash.toString('hex')}`;
pack(
  {
    name: '@declared/create',
    version: '1.0.0',
    createConfig: {
      templates: [
        { name: 'app', description: 'Application', template: './app' },
        { name: 'mono', description: 'Monorepo', template: './mono', monorepo: true },
        { name: 'hash', description: 'Pinned with a hash', template: './hash' },
        { name: 'settings', description: 'pnpm settings only', template: './settings' },
      ],
    },
  },
  {
    'app/package.json': json(project),
    'mono/package.json': json(project),
    'mono/pnpm-workspace.yaml': Buffer.from('packages:\n  - packages/*\n'),
    'hash/package.json': json({ ...project, packageManager: hash }),
    'settings/package.json': json({ ...project, packageManager: undefined }),
    'settings/pnpm-workspace.yaml': Buffer.from('allowBuilds:\n  esbuild: true\n'),
  },
);

writeFileSync(path.join(root, 'mock-manifest.json'), json(manifest));
