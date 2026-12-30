import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import { expect, it } from 'vitest';

import type { JsonObject } from '../../../cli/src/utils/json-value.ts';
import { isObjectValue, parseJsonObject } from '../../../cli/src/utils/json-value.ts';
import { RegistryCache } from '../registry-cache.ts';

it('prewarms every generated archive once and picks up changed fixture versions', async () => {
  const script = fileURLToPath(new URL('../local-npm-registry.ts', import.meta.url));
  const root = mkdtempSync(path.join(tmpdir(), 'vp-prewarm-manifest-test-'));
  const requests: Array<string> = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    res.end(Buffer.from([0, 255, 128]));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing registry address');
    }
    const registry = `http://127.0.0.1:${address.port}`;
    const manifest = path.join(root, 'prewarm.json');
    const cache = path.join(root, 'cache');
    const first = `${registry}/bun-1.0.0.tgz`;
    const second = `${registry}/bun-2.0.0.tgz`;
    const run = () =>
      promisify(execFile)(
        process.execPath,
        [script, '--snapshot-cache', cache, '--prewarm-manifest', manifest],
        { timeout: 10_000 },
      );
    writeFileSync(manifest, JSON.stringify([first, first]));
    await run();
    writeFileSync(manifest, JSON.stringify([first, second]));
    await run();
    expect(requests).toEqual(['/bun-1.0.0.tgz', '/bun-2.0.0.tgz']);
    for (const url of [first, second]) {
      expect((await new RegistryCache(cache).get(url, 'application/octet-stream')).body).toEqual(
        Buffer.from([0, 255, 128]),
      );
    }
    expect(requests).toHaveLength(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'shares a registry with snapshot processes without changing their environment (packed: %s)',
  (packed) => {
    const script = fileURLToPath(new URL('../local-npm-registry.ts', import.meta.url));
    const fixtures = fileURLToPath(
      new URL('../../../../crates/vp_cli_snapshots/tests/cli_snapshots/registry', import.meta.url),
    );
    const root = mkdtempSync(path.join(tmpdir(), 'vp-registry-runner-test-'));
    try {
      writeFileSync(path.join(root, '.npmrc'), 'registry=https://127.0.0.1:9\n');
      // The runner prepares packed archives after the wrapper starts. A request
      // for the packed registry must load them before checking local versions.
      const probe = `
        const { cpSync, mkdirSync } = require('node:fs');
        const packed = ${packed};
        const env = JSON.parse(process.env[packed
          ? 'VP_SNAP_PACKED_REGISTRY_ENV' : 'VP_SNAP_SHARED_REGISTRY_ENV']);
        if (packed) {
          mkdirSync('packages');
          cpSync(${JSON.stringify(path.join(fixtures, 'tarballs/is-number-7.0.0.tgz'))},
            'packages/is-number-7.0.0.tgz');
        }
        (async () => {
          const registry = env.NPM_CONFIG_REGISTRY;
          const name = packed ? 'is-number' : 'vp-test-echo';
          const responses = await Promise.all([1, 2].map(async () => {
            const metadata = await (await fetch(registry + '/' + name + '/latest')).json();
            const bytes = await (await fetch(metadata.dist.tarball)).arrayBuffer();
            if (!bytes.byteLength) throw new Error('empty tarball');
            return metadata.version;
          }));
          console.log(JSON.stringify({ env, responses,
            registry: process.env.NPM_CONFIG_REGISTRY, cache: process.env.YARN_GLOBAL_FOLDER }));
          process.exitCode = 7;
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `;
      const result = spawnSync(
        process.execPath,
        [
          script,
          '--snapshot-runner',
          '--live',
          '--snapshot-fixtures',
          fixtures,
          ...(packed ? ['--packages-dir', path.join(root, 'packages')] : []),
          '--',
          process.execPath,
          '-e',
          probe,
        ],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 10_000,
          env: {
            ...process.env,
            SNAP_LOCAL_VP_PACKAGES_DIR: '',
            NPM_CONFIG_REGISTRY: 'https://127.0.0.1:9',
            YARN_GLOBAL_FOLDER: 'unchanged',
          },
        },
      );
      expect(result.stderr).toBe('');
      expect(result.status).toBe(7);
      const output = JSON.parse(result.stdout);
      expect(output.responses).toEqual(Array(2).fill(packed ? '7.0.0' : '1.0.0'));
      expect(output.registry).toBe('https://127.0.0.1:9');
      expect(output.cache).toBe('unchanged');
      expect(existsSync(output.env.YARN_GLOBAL_FOLDER)).toBe(false);
      expect(existsSync(output.env.BUN_INSTALL_CACHE_DIR)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('does not close idle connections', () => {
  const script = fileURLToPath(new URL('../local-npm-registry.ts', import.meta.url));
  // Node.js sends its idle timeout in this header, and no header without one.
  const probe = `fetch(process.env.NPM_CONFIG_REGISTRY + '/-/vp-test/requests')
    .then((response) => console.log(response.status, response.headers.get('keep-alive')));`;
  const output = execFileSync(process.execPath, [script, '--', process.execPath, '-e', probe], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, SNAP_LOCAL_VP_PACKAGES_DIR: '' },
  });
  expect(output.trim()).toBe('200 null');
});

it('isolates and cleans the platform temp directory used by bunx on each registry run', () => {
  const script = fileURLToPath(new URL('../local-npm-registry.ts', import.meta.url));
  const probe = `
    const fs = require('node:fs');
    console.log(JSON.stringify({
      cache: process.env.BUN_INSTALL_CACHE_DIR,
      temporary: process.env.BUN_TMPDIR,
      platformTemporary: process.env.TMPDIR,
      exists: fs.existsSync(process.env.TMPDIR ?? ''),
    }));
  `;
  const caches = new Set<string>();
  for (let run = 0; run < 2; run++) {
    const output = execFileSync(process.execPath, [script, '--', process.execPath, '-e', probe], {
      cwd: path.dirname(script),
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, SNAP_LOCAL_VP_PACKAGES_DIR: '' },
    });
    const result = JSON.parse(output);
    expect(result.platformTemporary).toBe(path.join(result.cache, '.tmp'));
    expect(result.temporary).toBe(result.platformTemporary);
    expect(result.exists).toBe(true);
    expect(existsSync(result.cache)).toBe(false);
    expect(caches.has(result.cache)).toBe(false);
    caches.add(result.cache);
  }
});

it.each([false, true])(
  'serves fixture metadata and tarballs without upstream requests (live: %s)',
  (live) => {
    const script = fileURLToPath(new URL('../local-npm-registry.ts', import.meta.url));
    const fixtures = fileURLToPath(
      new URL('../../../../crates/vp_cli_snapshots/tests/cli_snapshots/registry', import.meta.url),
    );
    const root = mkdtempSync(path.join(tmpdir(), 'vp-registry-fixtures-test-'));
    const packages = live
      ? ['vp-test-echo', 'vp-test-upper']
      : ['testnpm2', 'vp-test-echo', 'vp-test-upper', 'is-number', 'yocto-queue'];
    try {
      // An accidental fallback fails immediately instead of reaching npm.
      writeFileSync(path.join(root, '.npmrc'), 'registry=https://127.0.0.1:9\n');
      writeFileSync(
        path.join(root, 'mock-manifest.json'),
        JSON.stringify({
          'testnpm2/fixture-tag': { name: 'fixture override', version: '9.0.0' },
        }),
      );
      const log = path.join(root, 'requests.jsonl');
      const probe = `
      const assert = require('node:assert/strict');
      const { createHash } = require('node:crypto');
      (async () => {
        const registry = process.env.NPM_CONFIG_REGISTRY;
        const selected = {
          'is-number': ['6.0.0', '7.0.0'],
          'yocto-queue': ['0.1.0', '1.0.0', '1.2.2'],
        };
        for (const name of ${JSON.stringify(packages)}) {
          const metadata = await (await fetch(registry + '/' + name)).json();
          const version = await (await fetch(registry + '/' + name + '/latest')).json();
          if (version.version !== metadata['dist-tags'].latest) throw new Error('version mismatch');
          if (selected[name]) assert.deepEqual(Object.keys(metadata.versions), selected[name]);
          for (const recorded of Object.values(metadata.versions)) {
            if (!recorded.dist.tarball.startsWith(registry + '/')) throw new Error('remote tarball');
            const bytes = Buffer.from(await (await fetch(recorded.dist.tarball)).arrayBuffer());
            const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
            if (integrity !== recorded.dist.integrity) throw new Error('tarball integrity mismatch');
          }
          console.log(version.name + '@' + version.version);
        }
        const override = await (await fetch(registry + '/testnpm2/fixture-tag')).json();
        if (override.name !== 'fixture override') throw new Error('fixture did not win');
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `;
      const output = execFileSync(
        process.execPath,
        [
          script,
          ...(live ? ['--live'] : []),
          '--snapshot-cache',
          path.join(root, 'cache'),
          '--snapshot-fixtures',
          fixtures,
          '--request-log',
          log,
          '--',
          process.execPath,
          '-e',
          probe,
        ],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 10_000,
          env: { ...process.env, SNAP_LOCAL_VP_PACKAGES_DIR: '' },
        },
      );
      expect(output.trim().split(/\r?\n/)).toEqual(
        live
          ? ['vp-test-echo@1.0.0', 'vp-test-upper@1.0.0']
          : [
              'testnpm2@1.0.1',
              'vp-test-echo@1.0.0',
              'vp-test-upper@1.0.0',
              'is-number@7.0.0',
              'yocto-queue@1.2.2',
            ],
      );
      expect(
        readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => {
            const entry: unknown = JSON.parse(line);
            return typeof entry === 'object' && entry !== null && 'event' in entry
              ? entry.event
              : undefined;
          }),
      ).toEqual(Array(live ? 7 : 20).fill('fixture'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

function createTestTarball(
  entries: ReadonlyArray<{ name: string; content: string; sizeField?: string }>,
): Buffer {
  const chunks: Array<Buffer> = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content, 'utf8');
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    const sizeField = entry.sizeField ?? `${content.length.toString(8).padStart(11, '0')}\0`;
    header.write(sizeField, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (const byte of header) {
      checksum += byte;
    }
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    chunks.push(header, content);
    const remainder = content.length % 512;
    if (remainder !== 0) {
      chunks.push(Buffer.alloc(512 - remainder));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

function writeCachedPackument(cacheDir: string, url: string, packument: JsonObject): void {
  mkdirSync(cacheDir, { recursive: true });
  const key = createHash('sha256')
    .update(JSON.stringify([url, 'application/json']))
    .digest('hex');
  const header = JSON.stringify({ status: 200, contentType: 'application/json' });
  writeFileSync(path.join(cacheDir, key), `${header}\n${JSON.stringify(packument)}`);
}

it('exposes local tarball README metadata on packuments and overrides upstream readmes', () => {
  const script = fileURLToPath(new URL('../local-npm-registry.ts', import.meta.url));
  const root = mkdtempSync(path.join(tmpdir(), 'vp-registry-readme-test-'));
  const packagesDir = path.join(root, 'packages');
  const cacheDir = path.join(root, 'cache');
  const upstream = 'https://127.0.0.1:9';
  try {
    mkdirSync(packagesDir, { recursive: true });
    writeFileSync(path.join(root, '.npmrc'), `registry=${upstream}\n`);

    writeFileSync(
      path.join(packagesDir, 'local-only-pkg-1.0.0.tgz'),
      createTestTarball([
        { name: 'package/docs/README.md', content: '# Nested README\n' },
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'local-only-pkg', version: '1.0.0' }),
        },
        { name: 'package/README.md', content: '# Local Only README\n' },
      ]),
    );
    writeFileSync(
      path.join(packagesDir, 'empty-upstream-pkg-2.0.0.tgz'),
      createTestTarball([
        {
          name: './package/package.json',
          content: JSON.stringify({ name: 'empty-upstream-pkg', version: '2.0.0' }),
        },
        { name: './package/readme.md', content: '# Local Overlay README\n' },
      ]),
    );
    writeFileSync(
      path.join(packagesDir, 'existing-upstream-pkg-2.0.0.tgz'),
      createTestTarball([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'existing-upstream-pkg', version: '2.0.0' }),
        },
        { name: 'package/readme.md', content: '# Local Override README\n' },
      ]),
    );
    writeFileSync(
      path.join(packagesDir, 'empty-local-readme-pkg-2.0.0.tgz'),
      createTestTarball([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'empty-local-readme-pkg', version: '2.0.0' }),
        },
        { name: 'package/readme.md', content: '' },
      ]),
    );
    writeFileSync(
      path.join(packagesDir, 'fallback-upstream-pkg-2.0.0.tgz'),
      createTestTarball([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'fallback-upstream-pkg', version: '2.0.0' }),
        },
      ]),
    );
    writeFileSync(
      path.join(packagesDir, 'no-readme-pkg-1.0.0.tgz'),
      createTestTarball([
        { name: 'package/docs/README.md', content: '# Nested Only\n' },
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'no-readme-pkg', version: '1.0.0' }),
        },
      ]),
    );

    writeCachedPackument(cacheDir, `${upstream}/empty-upstream-pkg`, {
      name: 'empty-upstream-pkg',
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { name: 'empty-upstream-pkg', version: '1.0.0' } },
      time: { created: '2020-01-01T00:00:00.000Z', '1.0.0': '2020-01-01T00:00:00.000Z' },
      readme: '',
      readmeFilename: '',
    });
    writeCachedPackument(cacheDir, `${upstream}/existing-upstream-pkg`, {
      name: 'existing-upstream-pkg',
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { name: 'existing-upstream-pkg', version: '1.0.0' } },
      time: { created: '2020-01-01T00:00:00.000Z', '1.0.0': '2020-01-01T00:00:00.000Z' },
      readme: '# Upstream README\n',
      readmeFilename: 'README.md',
    });
    writeCachedPackument(cacheDir, `${upstream}/empty-local-readme-pkg`, {
      name: 'empty-local-readme-pkg',
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { name: 'empty-local-readme-pkg', version: '1.0.0' } },
      time: { created: '2020-01-01T00:00:00.000Z', '1.0.0': '2020-01-01T00:00:00.000Z' },
      readme: '# Upstream README\n',
      readmeFilename: 'README.md',
    });
    writeCachedPackument(cacheDir, `${upstream}/fallback-upstream-pkg`, {
      name: 'fallback-upstream-pkg',
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { name: 'fallback-upstream-pkg', version: '1.0.0' } },
      time: { created: '2020-01-01T00:00:00.000Z', '1.0.0': '2020-01-01T00:00:00.000Z' },
      readme: '# Upstream Fallback README\n',
      readmeFilename: 'README.md',
    });

    const probe = `
      (async () => {
        const registry = process.env.NPM_CONFIG_REGISTRY;
        const names = [
          'local-only-pkg',
          'empty-upstream-pkg',
          'existing-upstream-pkg',
          'empty-local-readme-pkg',
          'fallback-upstream-pkg',
          'no-readme-pkg',
        ];
        const result = {};
        for (const name of names) {
          result[name] = await (await fetch(registry + '/' + name)).json();
        }
        console.log(JSON.stringify(result));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `;

    const output = execFileSync(
      process.execPath,
      [
        script,
        '--packages-dir',
        packagesDir,
        '--snapshot-cache',
        cacheDir,
        '--',
        process.execPath,
        '-e',
        probe,
      ],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, SNAP_LOCAL_VP_PACKAGES_DIR: '' },
      },
    );
    const result = parseJsonObject(output);
    const getPackument = (name: string) => {
      const entry = result[name];
      if (!isObjectValue(entry) || !isObjectValue(entry.versions)) {
        throw new Error(`Expected packument for ${name}`);
      }
      return {
        readme: entry.readme,
        readmeFilename: entry.readmeFilename,
        versions: entry.versions,
      };
    };
    const getVersion = (name: string, version: string) => {
      const entry = getPackument(name).versions[version];
      if (!isObjectValue(entry)) {
        throw new Error(`Expected version ${version} for ${name}`);
      }
      return entry;
    };

    const localOnly = getPackument('local-only-pkg');
    expect(localOnly.readme).toBe('# Local Only README\n');
    expect(localOnly.readmeFilename).toBe('README.md');
    expect(getVersion('local-only-pkg', '1.0.0').readme).toBe('# Local Only README\n');
    expect(getVersion('local-only-pkg', '1.0.0').readmeFilename).toBe('README.md');

    const emptyUpstream = getPackument('empty-upstream-pkg');
    expect(emptyUpstream.readme).toBe('# Local Overlay README\n');
    expect(emptyUpstream.readmeFilename).toBe('readme.md');
    expect(Object.keys(emptyUpstream.versions).toSorted()).toEqual(['1.0.0', '2.0.0']);
    expect(getVersion('empty-upstream-pkg', '2.0.0').readme).toBe('# Local Overlay README\n');

    const existingUpstream = getPackument('existing-upstream-pkg');
    expect(existingUpstream.readme).toBe('# Local Override README\n');
    expect(existingUpstream.readmeFilename).toBe('readme.md');
    expect(getVersion('existing-upstream-pkg', '2.0.0').readme).toBe('# Local Override README\n');

    const emptyLocalReadme = getPackument('empty-local-readme-pkg');
    expect(emptyLocalReadme.readme).toBe('');
    expect(emptyLocalReadme.readmeFilename).toBe('readme.md');
    expect(getVersion('empty-local-readme-pkg', '2.0.0').readme).toBe('');
    expect(getVersion('empty-local-readme-pkg', '2.0.0').readmeFilename).toBe('readme.md');

    const fallbackUpstream = getPackument('fallback-upstream-pkg');
    expect(fallbackUpstream.readme).toBe('# Upstream Fallback README\n');
    expect(fallbackUpstream.readmeFilename).toBe('README.md');

    const noReadme = getPackument('no-readme-pkg');
    expect(noReadme.readme).toBeUndefined();
    expect(noReadme.readmeFilename).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  ['negative size', '-0000001000\0'],
  ['non-octal size', '00000000088\0'],
])('rejects malformed tar header (%s) with an error naming the archive path', (_label, badSize) => {
  const script = fileURLToPath(new URL('../local-npm-registry.ts', import.meta.url));
  const root = mkdtempSync(path.join(tmpdir(), 'vp-registry-bad-tar-test-'));
  const packagesDir = path.join(root, 'packages');
  const tgzPath = path.join(packagesDir, 'bad-tar-1.0.0.tgz');
  try {
    mkdirSync(packagesDir, { recursive: true });
    writeFileSync(
      tgzPath,
      createTestTarball([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'bad-tar', version: '1.0.0' }),
        },
        {
          name: 'package/corrupt.txt',
          content: '',
          sizeField: badSize,
        },
      ]),
    );
    const result = spawnSync(
      process.execPath,
      [script, '--packages-dir', packagesDir, '--', process.execPath, '-e', ''],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, SNAP_LOCAL_VP_PACKAGES_DIR: '' },
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`Invalid tar entry size in ${tgzPath}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
