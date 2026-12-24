import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parse as parseJsonc } from 'jsonc-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAllDocuments, parseDocument } from 'yaml';

import { PackageManager } from '../../types/index.ts';
import { applyVitestV5Migration, planVitestV5Migration } from '../migrator.ts';

// These projects have no installed packages, even when the test runner exposes its own vite-plus.
vi.mock(import('../../utils/package.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  detectPackageMetadata: () => undefined,
}));

vi.mock('yaml', async (importOriginal) => {
  const yaml = await importOriginal<{
    parseDocument: typeof parseDocument;
    parseAllDocuments: typeof parseAllDocuments;
  }>();
  return {
    ...yaml,
    parseDocument: vi.fn<typeof yaml.parseDocument>(yaml.parseDocument),
    parseAllDocuments: vi.fn<typeof yaml.parseAllDocuments>(yaml.parseAllDocuments),
  };
});

vi.mock(import('jsonc-parser'), async (importOriginal) => {
  const jsonc = await importOriginal();
  return { ...jsonc, parse: vi.fn<typeof jsonc.parse>(jsonc.parse) };
});

const directories: Array<string> = [];
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const formats = ['pnpm', 'npm', 'npm-shrinkwrap', 'yarn', 'yarn-classic', 'bun'] as const;

function writeProject(
  manager: PackageManager,
  manifest: { devDependencies: Record<string, string>; scripts?: Record<string, string> },
  filename: string,
  lock: string,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-vitest-lock-'));
  directories.push(root);
  const file = path.join(root, filename);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(root, 'vite.config.ts'), 'export default { test: {} };');
  fs.writeFileSync(file, lock);
  return {
    root,
    manager,
    file,
    lock,
    plan: () => planVitestV5Migration({ rootDir: root, packageManager: manager }),
  };
}

function project(
  format: (typeof formats)[number],
  spec = '^4 || ^5',
  version = '4.1.11',
  lockedSpec = spec,
) {
  const manifest = { devDependencies: { vitest: lockedSpec } };
  let manager: PackageManager;
  let filename: string;
  let content: string;
  if (format === 'pnpm') {
    manager = PackageManager.pnpm;
    filename = 'pnpm-lock.yaml';
    content = JSON.stringify({
      lockfileVersion: '9.0',
      importers: {
        '.': { devDependencies: { vitest: { specifier: lockedSpec, version } } },
      },
    });
  } else if (format === 'npm' || format === 'npm-shrinkwrap') {
    manager = PackageManager.npm;
    filename = format === 'npm' ? 'package-lock.json' : 'npm-shrinkwrap.json';
    content = JSON.stringify({
      lockfileVersion: 3,
      packages: { '': manifest, 'node_modules/vitest': { version } },
    });
  } else if (format === 'bun') {
    manager = PackageManager.bun;
    filename = 'bun.lock';
    content = JSON.stringify({
      lockfileVersion: 1,
      workspaces: { '': manifest },
      packages: { vitest: [`vitest@${version}`, '', {}, 'sha512-test'] },
    });
  } else if (format === 'yarn') {
    manager = PackageManager.yarn;
    filename = 'yarn.lock';
    content = `__metadata:\n  version: 8\n${JSON.stringify(`vitest@npm:${lockedSpec}`)}:\n  version: ${version}\n  resolution: "vitest@npm:${version}"\n`;
  } else {
    manager = PackageManager.yarn;
    filename = 'yarn.lock';
    content = `# yarn lockfile v1\n\n${JSON.stringify(`vitest@${lockedSpec}`)}:\n  version "${version}"\n  resolved "https://registry.npmjs.org/vitest/-/vitest-${version}.tgz"\n`;
  }
  return writeProject(manager, { devDependencies: { vitest: spec } }, filename, content);
}

function directYarnCatalogProject(spec: string, range: string, version: string) {
  const fixture = writeProject(
    PackageManager.yarn,
    { devDependencies: { vitest: spec }, scripts: { test: 'vitest run' } },
    'yarn.lock',
    `__metadata:
  version: 10
"app@workspace:.":
  resolution: "app@workspace:."
  dependencies:
    vitest: "${spec}"
"vitest@npm:${range}":
  resolution: "vitest@npm:${version}"
"vitest@npm:^4":
  resolution: "vitest@npm:4.1.11"
`,
  );
  const name = spec.slice('catalog:'.length);
  const config = name
    ? `catalogs:\n  ${name}:\n    vitest: "${range}"\n`
    : `catalog:\n  vitest: "${range}"\n`;
  fs.writeFileSync(path.join(fixture.root, '.yarnrc.yml'), config);
  return fixture;
}

function bundledYarnProject(spec = '^1.10.0', lock?: string) {
  const manifest = { scripts: { test: 'vp test' }, devDependencies: { 'vite-plus': spec } };
  const reference = spec.startsWith('catalog:') ? spec : `npm:${spec}`;
  return writeProject(
    PackageManager.yarn,
    manifest,
    'yarn.lock',
    lock ??
      `__metadata:
  version: 8
"app@workspace:.":
  resolution: "app@workspace:."
  dependencies:
    vite-plus: "${reference}"
"vite-plus@npm:^1.10.0, vite-plus@npm:1.10.0":
  resolution: "vite-plus@npm:1.10.0"
  dependencies:
    vitest: "npm:5.1.2"
"vitest@npm:5.1.2, vitest@npm:^5":
  resolution: "vitest@npm:5.1.2"
"vitest@npm:^4":
  resolution: "vitest@npm:4.1.11"
`,
  );
}

describe('Vitest source versions from lockfiles', () => {
  it.each(
    formats.flatMap((format) => ['4.1.11', '5.0.0'].map((version) => [format, version] as const)),
  )('uses the original %s lockfile runner %s without node_modules', (format, version) => {
    const fixture = project(format, '^4 || ^5', version);
    const plan = fixture.plan();
    expect(plan.projects[0].sourceVersion).toBe(version);
    expect(plan.projects[0].options.preserveV4).toBe(version.startsWith('4'));
    expect(plan.findings).toEqual([]);
    fs.appendFileSync(fixture.file, '\n');
    expect(() => applyVitestV5Migration(plan)).toThrow('Migration input changed');
  });

  it.each(formats.flatMap((format) => ['latest', '*'].map((spec) => [format, spec] as const)))(
    'resolves %s lockfile dist-tags and broad ranges: %s',
    (format, spec) => {
      expect(project(format, spec).plan().projects[0].sourceVersion).toBe('4.1.11');
    },
  );

  it.each(
    formats.flatMap((format) => [
      [format, '1.4.2', true] as const,
      [format, '1.4.3', false] as const,
    ]),
  )('reads the Cloudflare plugin version from %s locks: %s', (format, version, blocks) => {
    const plugin = '@cloudflare/vitest-plugin';
    const { root, file, lock, plan } = project(format, '^1.4.0', version);
    fs.writeFileSync(file, lock.replaceAll('vitest', plugin));
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ devDependencies: { vitest: '4.1.11', [plugin]: '^1.4.0' } }),
    );
    expect(plan().findings.some(({ severity }) => severity === 'block')).toBe(blocks);
  });

  it.each(
    (['npm', 'yarn', 'yarn-classic', 'bun'] as const).flatMap((format) => [
      [format, '1.4.2', true] as const,
      [format, '1.4.3', false] as const,
    ]),
  )('reads an aliased Cloudflare plugin from %s locks: %s', (format, version, blocks) => {
    const name = '@cloudflare/vitest-pool-workers';
    const plugin = '@cloudflare/vitest-plugin';
    const spec = `npm:${plugin}@^1.4.2`;
    const manifest = { devDependencies: { vitest: '4.1.11', [name]: spec } };
    const { root, file, plan } = project(format);
    const locks = {
      npm: JSON.stringify({
        packages: { '': manifest, [`node_modules/${name}`]: { name: plugin, version } },
      }),
      yarn: `__metadata:\n  version: 8\n"${name}@${spec}":\n  version: ${version}\n  resolution: "${plugin}@npm:${version}"\n`,
      'yarn-classic': `# yarn lockfile v1\n\n"${name}@${spec}":\n  version "${version}"\n`,
      bun: JSON.stringify({
        workspaces: { '': manifest },
        packages: { [name]: [`${plugin}@${version}`, '', {}, 'sha512-test'] },
      }),
    };
    fs.writeFileSync(file, locks[format]);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest));
    expect(plan().findings.some(({ severity }) => severity === 'block')).toBe(blocks);
  });

  it('resolves a pnpm importer alongside unrelated YAML aliases', () => {
    const fixture = project('pnpm');
    fs.writeFileSync(
      fixture.file,
      `lockfileVersion: '9.0'
importers:
  '.':
    devDependencies:
      vitest: { specifier: '^4 || ^5', version: 4.1.11 }
metadata: &metadata
  reference: *metadata
`,
    );
    expect(fixture.plan().projects[0].sourceVersion).toBe('4.1.11');
  });

  // pnpm 12 can write a boot document with pnpm itself before the project
  // document. Both use the `.` importer and have their own packages/snapshots.
  const pnpm12BootDocument = `---
lockfileVersion: '9.0'
importers:
  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm: { specifier: 12.11.2, version: 12.11.2 }
packages:
  pnpm@12.11.2: { resolution: { integrity: sha512-test } }
snapshots:
  pnpm@12.11.2: {}
`;
  function addPnpm12BootDocument(file: string, boot = pnpm12BootDocument) {
    fs.writeFileSync(file, `${boot}---\n${fs.readFileSync(file, 'utf8')}`);
  }

  it.each(['^4 || ^5', 'latest', '*'] as const)(
    'resolves the pnpm 12 two-document lockfile range %s',
    (spec) => {
      const fixture = project('pnpm', spec);
      addPnpm12BootDocument(fixture.file);
      const plan = fixture.plan();
      expect(plan.projects[0].sourceVersion).toBe('4.1.11');
      expect(plan.projects[0].options.preserveV4).toBe(true);
      expect(plan.findings).toEqual([]);
    },
  );

  it('follows pnpm 12 package snapshots in the project document', () => {
    const fixture = project('pnpm');
    fs.writeFileSync(
      path.join(fixture.root, 'package.json'),
      JSON.stringify({
        scripts: { test: 'vp test' },
        devDependencies: { 'vite-plus': '^0.2.0' },
      }),
    );
    fs.writeFileSync(
      fixture.file,
      `lockfileVersion: '9.0'
importers:
  .:
    devDependencies:
      vite-plus: { specifier: '^0.2.0', version: 0.2.0 }
snapshots:
  vitest@5.0.0: {}
  vite-plus@0.2.0: { dependencies: { vitest: 4.1.11 } }
`,
    );
    addPnpm12BootDocument(fixture.file);
    expect(fixture.plan().projects[0].sourceVersion).toBe('4.1.11');
  });

  it('rejects a stale pnpm 12 importer edge in the project document', () => {
    const fixture = project('pnpm', '^4 || ^5', '4.1.11', '^4.0.0');
    addPnpm12BootDocument(fixture.file);
    expect(fixture.plan().findings).toContainEqual(
      expect.objectContaining({ code: 'source-version', severity: 'block' }),
    );
  });

  it('rejects a pnpm 12 lockfile with a malformed boot document', () => {
    const fixture = project('pnpm');
    addPnpm12BootDocument(fixture.file, pnpm12BootDocument.replace('pnpm: {', 'pnpm: ['));
    expect(fixture.plan().projects[0].sourceVersion).toBeUndefined();
  });

  it('rejects a pnpm 12 lockfile with a malformed project document', () => {
    const fixture = project('pnpm');
    fs.writeFileSync(fixture.file, '{ invalid\n');
    addPnpm12BootDocument(fixture.file);
    expect(fixture.plan().projects[0].sourceVersion).toBeUndefined();
  });

  it.each(formats)('rejects stale %s importer/descriptor edges', (format) => {
    const plan = project(format, '^4 || ^5', '4.1.11', '^4.0.0').plan();
    expect(plan.findings).toContainEqual(
      expect.objectContaining({ code: 'source-version', severity: 'block' }),
    );
  });

  it.each(formats)('rejects malformed %s locks', (format) => {
    const fixture = project(format);
    fs.writeFileSync(fixture.file, '{ invalid');
    expect(fixture.plan().projects[0].sourceVersion).toBeUndefined();
  });

  it('resolves a workspace npm edge before an unrelated root runner', () => {
    const fixture = project('npm');
    const pkg = { devDependencies: { vitest: '^4 || ^5' } };
    fs.mkdirSync(path.join(fixture.root, 'packages/unit'), { recursive: true });
    fs.writeFileSync(path.join(fixture.root, 'packages/unit/package.json'), JSON.stringify(pkg));
    fs.writeFileSync(
      fixture.file,
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': pkg,
          'packages/unit': pkg,
          'node_modules/vitest': { version: '5.0.0' },
          'packages/unit/node_modules/vitest': { version: '4.1.11' },
        },
      }),
    );
    const plan = planVitestV5Migration({
      rootDir: fixture.root,
      packageManager: PackageManager.npm,
      packages: [{ name: 'unit', path: 'packages/unit' }],
    });
    expect(plan.projects.map(({ sourceVersion }) => sourceVersion)).toEqual(['5.0.0', '4.1.11']);
  });

  it('reuses a pnpm lockfile within a plan without sharing versions between importers or plans', () => {
    const fixture = project('pnpm');
    const packages = [
      { name: 'unit', path: 'packages/unit' },
      { name: 'inherited', path: 'packages/inherited' },
    ];
    for (const pkg of packages) {
      fs.mkdirSync(path.join(fixture.root, pkg.path), { recursive: true });
      fs.writeFileSync(
        path.join(fixture.root, pkg.path, 'package.json'),
        JSON.stringify(pkg.name === 'unit' ? { devDependencies: { vitest: '^4 || ^5' } } : {}),
      );
    }
    const lock = JSON.parse(fs.readFileSync(fixture.file, 'utf8'));
    lock.importers['packages/unit'] = {
      devDependencies: { vitest: { specifier: '^4 || ^5', version: '5.0.0' } },
    };
    lock.importers['packages/inherited'] = {};
    fs.writeFileSync(fixture.file, JSON.stringify(lock));
    const workspace = { rootDir: fixture.root, packageManager: PackageManager.pnpm, packages };
    const plan = planVitestV5Migration(workspace);
    expect(plan.projects.map(({ sourceVersion }) => sourceVersion)).toEqual([
      '4.1.11',
      '5.0.0',
      '4.1.11',
    ]);
    expect(parseAllDocuments).toHaveBeenCalledTimes(1);

    lock.importers['.'].devDependencies.vitest.version = '5.0.0';
    fs.writeFileSync(fixture.file, JSON.stringify(lock));
    expect(() => applyVitestV5Migration(plan)).toThrow('Migration input changed');
    expect(
      planVitestV5Migration(workspace).projects.map(({ sourceVersion }) => sourceVersion),
    ).toEqual(['5.0.0', '5.0.0', '5.0.0']);
    expect(parseAllDocuments).toHaveBeenCalledTimes(2);

    fs.writeFileSync(fixture.file, '{ invalid');
    expect(
      planVitestV5Migration(workspace).projects.map(({ sourceVersion }) => sourceVersion),
    ).toEqual([undefined, undefined, undefined]);
    expect(parseAllDocuments).toHaveBeenCalledTimes(3);
    fs.writeFileSync(fixture.file, JSON.stringify(lock));
    expect(
      planVitestV5Migration(workspace).projects.map(({ sourceVersion }) => sourceVersion),
    ).toEqual(['5.0.0', '5.0.0', '5.0.0']);
    expect(parseAllDocuments).toHaveBeenCalledTimes(4);
  });

  it.each(formats)('reads and parses the %s lockfile once per plan', (format) => {
    const fixture = project(format);
    const member = 'packages/unit';
    fs.mkdirSync(path.join(fixture.root, member), { recursive: true });
    fs.writeFileSync(
      path.join(fixture.root, member, 'package.json'),
      JSON.stringify({ devDependencies: { vitest: '^4 || ^5' } }),
    );
    if (format === 'pnpm' || fixture.manager === PackageManager.npm || format === 'bun') {
      const lock = JSON.parse(fs.readFileSync(fixture.file, 'utf8'));
      const importers =
        format === 'pnpm'
          ? lock.importers
          : fixture.manager === PackageManager.npm
            ? lock.packages
            : lock.workspaces;
      importers[member] = importers[format === 'pnpm' ? '.' : ''];
      fs.writeFileSync(fixture.file, JSON.stringify(lock));
    }
    const before = fs.readFileSync(fixture.file, 'utf8');
    const reads = vi.spyOn(fs, 'readFileSync');
    const json = vi.spyOn(JSON, 'parse');
    const workspace = {
      rootDir: fixture.root,
      packageManager: fixture.manager,
      packages: [{ name: 'unit', path: member }],
    };
    const plan = planVitestV5Migration(workspace);
    expect(plan.projects.map(({ sourceVersion }) => sourceVersion)).toEqual(['4.1.11', '4.1.11']);
    // One read captures the input snapshot and one parses the lockfile.
    expect(reads.mock.calls.filter(([file]) => file === fixture.file)).toHaveLength(2);
    const parses =
      fixture.manager === PackageManager.npm
        ? json.mock.calls.filter(([source]) => source === before)
        : format === 'bun'
          ? vi.mocked(parseJsonc).mock.calls.filter(([source]) => source === before)
          : vi.mocked(format === 'pnpm' ? parseAllDocuments : parseDocument).mock.calls;
    expect(parses).toHaveLength(1);

    const after = before.replaceAll('4.1.11', '5.0.0');
    fs.writeFileSync(fixture.file, after);
    expect(() => applyVitestV5Migration(plan)).toThrow('Migration input changed');
    expect(
      planVitestV5Migration(workspace).projects.map(({ sourceVersion }) => sourceVersion),
    ).toEqual(['5.0.0', '5.0.0']);

    fs.writeFileSync(fixture.file, '{ invalid');
    reads.mockClear();
    expect(
      planVitestV5Migration(workspace).projects.map(({ sourceVersion }) => sourceVersion),
    ).toEqual([undefined, undefined]);
    expect(reads.mock.calls.filter(([file]) => file === fixture.file)).toHaveLength(2);
    fs.writeFileSync(fixture.file, before);
    expect(
      planVitestV5Migration(workspace).projects.map(({ sourceVersion }) => sourceVersion),
    ).toEqual(['4.1.11', '4.1.11']);
  });

  it.each(['yarn', 'yarn-classic'] as const)(
    'keeps %s descriptor resolution package-specific when sharing a lockfile',
    (format) => {
      const fixture = project(format, '^4.1.0');
      fs.mkdirSync(path.join(fixture.root, 'unit'));
      fs.writeFileSync(
        path.join(fixture.root, 'unit/package.json'),
        JSON.stringify({ devDependencies: { vitest: '^5.0.0' } }),
      );
      fs.appendFileSync(
        fixture.file,
        format === 'yarn'
          ? '\n"vitest@npm:^5.0.0":\n  resolution: "vitest@npm:5.0.0"\n'
          : '\n"vitest@^5.0.0":\n  version "5.0.0"\n',
      );
      const plan = planVitestV5Migration({
        rootDir: fixture.root,
        packageManager: PackageManager.yarn,
        packages: [{ name: 'unit', path: 'unit' }],
      });
      expect(plan.projects.map(({ sourceVersion }) => sourceVersion)).toEqual(['4.1.11', '5.0.0']);
      expect(parseDocument).toHaveBeenCalledTimes(format === 'yarn' ? 1 : 2);
    },
  );

  it.each([
    ['catalog:', '*', '5.1.3'],
    ['catalog:', '^4 || ^5', '5.1.3'],
    ['catalog:tools', '^4 || ^5', '4.1.11'],
    ['catalog:', '^4.1.0', '4.1.11'],
  ])('uses the direct Yarn %s Vitest range %s locked to %s', (spec, range, version) => {
    const plan = directYarnCatalogProject(spec, range, version).plan();
    expect(plan.projects[0].sourceVersion).toBe(version);
    expect(plan.projects[0].options.preserveV4).toBe(version.startsWith('4'));
    expect(plan.findings).toEqual([]);
  });

  it.each([
    ['wrong workspace', 'app@workspace:.', 'app@workspace:other'],
    ['stale catalog name', 'catalog:tools', 'catalog:'],
    ['missing descriptor', 'vitest@npm:^4 || ^5', 'vitest@npm:^5'],
    ['incompatible version', 'vitest@npm:5.1.3', 'vitest@npm:6.0.0'],
    ['conflicting entries', 'vitest@npm:^4":', 'vitest@npm:^4, vitest@^4 || ^5":'],
  ])('blocks an unresolved direct Yarn catalog range (%s)', (_, from, to) => {
    const fixture = directYarnCatalogProject('catalog:tools', '^4 || ^5', '5.1.3');
    fs.writeFileSync(fixture.file, fixture.lock.replaceAll(from, to));
    expect(fixture.plan().findings).toContainEqual(
      expect.objectContaining({ code: 'source-version', severity: 'block' }),
    );
  });

  it.each(['1.10.0', '^1.10.0'])(
    'finds bundled Vitest from Yarn 3 lockfile entries for vite-plus@%s',
    (spec) => {
      // Yarn 3.6.0 keeps npm: in the keys but omits it from both dependency values.
      const fixture = bundledYarnProject(
        spec,
        `__metadata:
  version: 6
"app@workspace:.":
  resolution: "app@workspace:."
  dependencies:
    vite-plus: ${spec}
"vite-plus@npm:${spec}":
  resolution: "vite-plus@npm:1.10.0"
  dependencies:
    vitest: 5.1.2
"vitest@npm:5.1.2":
  resolution: "vitest@npm:5.1.2"
`,
      );
      const plan = fixture.plan();
      expect(plan.projects[0].sourceVersion).toBe('5.1.2');
      expect(plan.findings).toEqual([]);
    },
  );

  it('follows each Yarn workspace through its own locked vite-plus to the bundled runner', () => {
    const fixture = bundledYarnProject();
    const member = { name: '@app/unit', path: 'packages/unit' };
    fs.mkdirSync(path.join(fixture.root, member.path), { recursive: true });
    fs.writeFileSync(
      path.join(fixture.root, member.path, 'package.json'),
      JSON.stringify({ name: member.name, devDependencies: { 'vite-plus': '^0.2.0' } }),
    );
    fs.appendFileSync(
      fixture.file,
      `"@app/unit@workspace:packages/unit":
  resolution: "@app/unit@workspace:packages/unit"
  dependencies:
    vite-plus: "npm:^0.2.0"
"vite-plus@npm:^0.2.0":
  resolution: "vite-plus@npm:0.2.0"
  dependencies:
    vitest: "npm:^4"
`,
    );
    const plan = planVitestV5Migration({
      rootDir: fixture.root,
      packageManager: PackageManager.yarn,
      packages: [member],
    });
    expect(plan.projects.map(({ sourceVersion }) => sourceVersion)).toEqual(['5.1.2', '4.1.11']);
    expect(plan.findings).toEqual([]);
    expect(parseDocument).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['catalog:', 'catalog:\n  vite-plus: ^1.10.0\n'],
    [
      'catalog:tools',
      'catalog:\n  vite-plus: ^0.2.0\ncatalogs:\n  tools:\n    vite-plus: npm:^1.10.0\n',
    ],
  ])('follows the Yarn %s reference to its locked npm descriptor', (spec, config) => {
    const fixture = bundledYarnProject(spec);
    fs.writeFileSync(path.join(fixture.root, '.yarnrc.yml'), config);
    const plan = fixture.plan();
    expect(plan.projects[0].sourceVersion).toBe('5.1.2');
    expect(plan.findings).toEqual([]);
  });

  it.each([
    ['stale catalog name', 'catalog:tools', 'catalog:'],
    ['stale workspace range', 'catalog:tools', 'npm:^1.10.0'],
    ['missing descriptor', 'vite-plus@npm:^1.10.0', 'vite-plus@npm:^1.9.0'],
    ['ambiguous descriptor', 'vitest@npm:^4":', 'vitest@npm:^4, vite-plus@npm:^1.10.0":'],
  ])('blocks an unresolved Yarn catalog dependency (%s)', (_, from, to) => {
    const fixture = bundledYarnProject('catalog:tools');
    fs.writeFileSync(
      path.join(fixture.root, '.yarnrc.yml'),
      'catalogs:\n  tools:\n    vite-plus: ^1.10.0\n',
    );
    fs.writeFileSync(fixture.file, fixture.lock.replace(from, to));
    expect(fixture.plan().findings).toContainEqual(
      expect.objectContaining({ code: 'source-version', severity: 'block' }),
    );
  });

  it('only inherits the root Yarn runner when the member has no vite-plus of its own', () => {
    const fixture = bundledYarnProject();
    const packages = [
      { name: 'shared', path: 'packages/shared' },
      { name: 'missing', path: 'packages/missing' },
    ];
    for (const { name, path: relative } of packages) {
      const dir = path.join(fixture.root, relative);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name,
          scripts: { test: 'vp test' },
          devDependencies: name === 'missing' ? { 'vite-plus': '^0.2.0' } : {},
        }),
      );
    }
    const plan = planVitestV5Migration({
      rootDir: fixture.root,
      packageManager: PackageManager.yarn,
      packages,
    });
    expect(plan.projects.map(({ sourceVersion }) => sourceVersion)).toEqual([
      '5.1.2',
      '5.1.2',
      undefined,
    ]);
    expect(plan.findings).toContainEqual(
      expect.objectContaining({ code: 'source-version', severity: 'block' }),
    );
  });

  it.each([
    ['wrong workspace', 'app@workspace:.', 'app@workspace:other'],
    ['stale specifier', 'vite-plus: "npm:^1.10.0"', 'vite-plus: "npm:1.10.0"'],
    ['stale version', 'resolution: "vite-plus@npm:1.10.0"', 'resolution: "vite-plus@npm:0.2.0"'],
    ['missing edge', 'vitest: "npm:5.1.2"', 'vitest: "npm:5.1.1"'],
    ['ambiguous runner', 'vitest@npm:^4":', 'vitest@npm:^4, vitest@npm:5.1.2":'],
    ['conflicting vite-plus keys', 'vitest@npm:^4":', 'vitest@npm:^4, vite-plus@^1.10.0":'],
    ['conflicting Vitest keys', 'vitest@npm:^4":', 'vitest@npm:^4, vitest@5.1.2":'],
    ['incompatible runner', 'resolution: "vitest@npm:5.1.2"', 'resolution: "vitest@npm:4.1.11"'],
  ])('blocks when Yarn cannot prove the bundled version (%s)', (_, from, to) => {
    const fixture = bundledYarnProject();
    fs.writeFileSync(fixture.file, fixture.lock.replaceAll(from, to));
    expect(fixture.plan().findings).toContainEqual(
      expect.objectContaining({ code: 'source-version', severity: 'block' }),
    );
  });

  it('prefers an explicit Vitest dependency to the bundled Yarn runner', () => {
    const fixture = bundledYarnProject();
    fs.writeFileSync(
      path.join(fixture.root, 'package.json'),
      JSON.stringify({ devDependencies: { 'vite-plus': '^1.10.0', vitest: '^4' } }),
    );
    expect(fixture.plan().projects[0].sourceVersion).toBe('4.1.11');
  });

  it('prefers npm shrinkwrap over package-lock.json', () => {
    const fixture = project('npm-shrinkwrap');
    const otherLock = JSON.parse(fs.readFileSync(fixture.file, 'utf8'));
    otherLock.packages['node_modules/vitest'].version = '5.0.0';
    fs.writeFileSync(path.join(fixture.root, 'package-lock.json'), JSON.stringify(otherLock));
    expect(fixture.plan().projects[0].sourceVersion).toBe('4.1.11');
  });

  it('handles grouped Yarn classic descriptors', () => {
    const fixture = project('yarn-classic');
    fs.writeFileSync(
      fixture.file,
      `# yarn lockfile v1\n\n"vitest@^4 || ^5", vitest@^4.1.0:\n  version "4.1.11"\n`,
    );
    expect(fixture.plan().projects[0].sourceVersion).toBe('4.1.11');
  });

  it('rejects ambiguous Bun layouts instead of choosing a transitive version', () => {
    const fixture = project('bun');
    const lock = JSON.parse(fs.readFileSync(fixture.file, 'utf8'));
    lock.packages['other/vitest'] = ['vitest@5.0.0', '', {}, 'sha512-test'];
    fs.writeFileSync(fixture.file, JSON.stringify(lock));
    expect(fixture.plan().projects[0].sourceVersion).toBeUndefined();
  });

  it('does not use an unrelated nested Bun runner as the direct dependency', () => {
    const fixture = project('bun');
    const lock = JSON.parse(fs.readFileSync(fixture.file, 'utf8'));
    lock.packages['other/vitest'] = lock.packages.vitest;
    delete lock.packages.vitest;
    fs.writeFileSync(fixture.file, JSON.stringify(lock));
    expect(fixture.plan().projects[0].sourceVersion).toBeUndefined();
  });
});
