import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTarGzip } from 'nanotar';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { OrgManifest } from '../org-manifest.ts';
import {
  cleanupStaleStagingDirs,
  ensureOrgPackageExtracted,
  normalizeEntryName,
  parseEntryMode,
  readPackageJsonFromTarball,
  resolveBundledPath,
  resolveExtractionDir,
  sanitizeHostForPath,
} from '../org-tarball.ts';

const { mockGetVpDirs } = vi.hoisted(() => ({ mockGetVpDirs: vi.fn<() => { cache: string }>() }));

vi.mock('../../../binding/index.js', () => ({ getVpDirs: mockGetVpDirs }));

describe('resolveBundledPath', () => {
  const scratchDirs: Array<string> = [];

  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function tmpExtractedRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-org-tarball-'));
    scratchDirs.push(dir);
    // Populate it with a fake template directory.
    fs.mkdirSync(path.join(dir, 'templates', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'templates', 'demo', 'package.json'), '{"name":"demo"}');
    return dir;
  }

  it('resolves a simple ./subdir path', () => {
    const root = tmpExtractedRoot();
    expect(resolveBundledPath(root, './templates/demo')).toBe(path.join(root, 'templates', 'demo'));
  });

  it('rejects paths that escape the root via ..', () => {
    const root = tmpExtractedRoot();
    expect(() => resolveBundledPath(root, '../outside')).toThrow(/escapes the package root/);
  });

  it('rejects absolute paths', () => {
    const root = tmpExtractedRoot();
    expect(() => resolveBundledPath(root, '/etc/passwd')).toThrow(/must be relative/);
  });

  it('returns the resolved path even when it does not exist (caller handles ENOENT)', () => {
    const root = tmpExtractedRoot();
    expect(resolveBundledPath(root, './templates/ghost')).toBe(
      path.join(root, 'templates', 'ghost'),
    );
  });

  it('normalizes trailing slashes', () => {
    const root = tmpExtractedRoot();
    expect(resolveBundledPath(root, './templates/demo/')).toBe(
      path.join(root, 'templates', 'demo'),
    );
  });
});

describe('normalizeEntryName', () => {
  it('strips the `package/` prefix', () => {
    expect(normalizeEntryName('package/README.md')).toBe('README.md');
    expect(normalizeEntryName('package/src/index.ts')).toBe('src/index.ts');
  });

  it('normalizes leading `./` and backslashes to forward slashes', () => {
    expect(normalizeEntryName('./package/src/index.ts')).toBe('src/index.ts');
    expect(normalizeEntryName(String.raw`package\src\index.ts`)).toBe('src/index.ts');
  });

  it('returns null for the root `package/` directory and empty names', () => {
    expect(normalizeEntryName('package')).toBeNull();
    expect(normalizeEntryName('package/')).toBeNull();
    expect(normalizeEntryName('')).toBeNull();
  });

  it('returns null for PaxHeader metadata entries', () => {
    expect(normalizeEntryName('PaxHeader/foo')).toBeNull();
    expect(normalizeEntryName('package/PaxHeader/foo')).toBeNull();
  });

  it('returns null for entries outside the `package/` root', () => {
    expect(normalizeEntryName('not-package/foo.ts')).toBeNull();
    expect(normalizeEntryName('node_modules/foo/package.json')).toBeNull();
  });
});

function manifestFor(version: string): OrgManifest {
  return {
    scope: '@your-org',
    packageName: '@your-org/create',
    version,
    tarballUrl: 'https://registry.npmjs.org/@your-org/create/-/create-1.0.0.tgz',
    templates: [],
  };
}

/** A GitLab project registry: one host serves each project under its own path. */
function projectManifest(id: number, integrity?: string): OrgManifest {
  return {
    ...manifestFor('1.0.0'),
    tarballUrl: `https://gitlab.example.com/api/v4/projects/${id}/packages/npm/@your-org/create/-/create-1.0.0.tgz`,
    integrity,
  };
}

describe('resolveExtractionDir', () => {
  const cacheRoot = path.resolve(os.tmpdir(), 'vp-cache-root');

  it.each(['1.0.0', '0.0.0', '1.2.3', '2.0.0-beta.1', '10.20.30+build.5'])(
    'places version %s beneath the cache root',
    (version) => {
      const dir = resolveExtractionDir(cacheRoot, manifestFor(version));
      expect(path.dirname(dir)).toBe(
        path.join(cacheRoot, 'registry.npmjs.org', '@your-org', 'create', version),
      );
      expect(path.basename(dir)).toMatch(/^[0-9a-f]{64}$/);
    },
  );

  it('separates archives that share a host, scope, and version', () => {
    // Without integrity, the full URL tells the registries apart.
    expect(resolveExtractionDir(cacheRoot, projectManifest(1))).not.toBe(
      resolveExtractionDir(cacheRoot, projectManifest(2)),
    );
    // A republished archive gets its own directory.
    expect(resolveExtractionDir(cacheRoot, projectManifest(1, 'sha512-first'))).not.toBe(
      resolveExtractionDir(cacheRoot, projectManifest(1, 'sha512-second')),
    );
    // The same archive from another path shares the cached extraction.
    expect(resolveExtractionDir(cacheRoot, projectManifest(1, 'sha512-same'))).toBe(
      resolveExtractionDir(cacheRoot, projectManifest(2, 'sha512-same')),
    );
  });

  it('does not store the tarball URL in the cache path', () => {
    const manifest = {
      ...manifestFor('1.0.0'),
      tarballUrl: 'https://registry.example.com/secret-token/@your-org/create/-/create-1.0.0.tgz',
    };
    expect(resolveExtractionDir(cacheRoot, manifest)).not.toContain('secret-token');
  });

  // Three `..` segments reach the cache root; four escape it.
  it.each(['../../..', '../../../../outside', '../../../../../../outside-write', '/absolute'])(
    'rejects a version that resolves to or outside the cache root: %s',
    (version) => {
      expect(() => resolveExtractionDir(cacheRoot, manifestFor(version))).toThrow(
        /escapes the cache root/,
      );
    },
  );
});

describe('ensureOrgPackageExtracted', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects the cache root before filesystem or network activity', async () => {
    mockGetVpDirs.mockReturnValue({ cache: path.join(os.tmpdir(), 'vp-org-extraction-cache') });
    const exists = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    const mkdir = vi.spyOn(fs.promises, 'mkdir').mockResolvedValue(undefined);
    const readdir = vi.spyOn(fs.promises, 'readdir').mockResolvedValue([]);
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected download'));

    await expect(ensureOrgPackageExtracted(manifestFor('../../..'))).rejects.toThrow(
      /escapes the cache root/,
    );

    expect(exists).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(readdir).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('sanitizeHostForPath', () => {
  it('passes through plain hostnames untouched', () => {
    expect(sanitizeHostForPath('registry.npmjs.org')).toBe('registry.npmjs.org');
    expect(sanitizeHostForPath('private.example.com')).toBe('private.example.com');
  });

  it('replaces the port `:` so the cache path is valid on Windows', () => {
    expect(sanitizeHostForPath('localhost:4873')).toBe('localhost_4873');
  });

  it('strips IPv6 brackets and colons from the literal', () => {
    expect(sanitizeHostForPath('[::1]:4873')).toBe('___1__4873');
  });
});

describe('parseEntryMode', () => {
  it('parses octal `755` as 0o755', () => {
    expect(parseEntryMode('755')).toBe(0o755);
  });

  it('parses a longer octal string and masks to permission bits', () => {
    expect(parseEntryMode('100755')).toBe(0o755);
    // `104755` carries the setuid bit (0o4000) — drop it.
    expect(parseEntryMode('104755')).toBe(0o755);
  });

  it('returns undefined for missing or unparsable modes', () => {
    expect(parseEntryMode(undefined)).toBeUndefined();
    expect(parseEntryMode('')).toBeUndefined();
    expect(parseEntryMode('not-a-number')).toBeUndefined();
  });
});

describe('cleanupStaleStagingDirs', () => {
  const scratchDirs: Array<string> = [];

  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function tmpDestDir() {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-org-cleanup-'));
    scratchDirs.push(parent);
    const base = 'create-1.0.0';
    return { destDir: path.join(parent, base), parent, base };
  }

  // eslint-disable-next-line unicorn/consistent-function-scoping -- co-located with describe for readability
  function makeStaging(parent: string, base: string, ageMs: number): string {
    const name = `${base}.tmp-${process.pid}-${Date.now() - ageMs}`;
    const dir = path.join(parent, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'marker'), '');
    const then = new Date(Date.now() - ageMs);
    fs.utimesSync(dir, then, then);
    return dir;
  }

  it('deletes siblings older than 24h', async () => {
    const { destDir, parent, base } = tmpDestDir();
    const stale = makeStaging(parent, base, 25 * 60 * 60 * 1000);
    await cleanupStaleStagingDirs(destDir);
    expect(fs.existsSync(stale)).toBe(false);
  });

  it('leaves fresh siblings in place (concurrency safety)', async () => {
    const { destDir, parent, base } = tmpDestDir();
    const fresh = makeStaging(parent, base, 60 * 1000);
    await cleanupStaleStagingDirs(destDir);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it('ignores unrelated siblings (different basename prefix)', async () => {
    const { destDir, parent } = tmpDestDir();
    const other = makeStaging(parent, 'unrelated-2.0.0', 48 * 60 * 60 * 1000);
    await cleanupStaleStagingDirs(destDir);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('tolerates a missing parent directory', async () => {
    const destDir = path.join(os.tmpdir(), 'vp-org-cleanup-missing', 'nope');
    await expect(cleanupStaleStagingDirs(destDir)).resolves.toBeUndefined();
  });
});

describe('archive resource limits', () => {
  const scratchDirs: Array<string> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of scratchDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function mockCacheDir(): string {
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-org-limits-'));
    scratchDirs.push(cache);
    mockGetVpDirs.mockReturnValue({ cache });
    return cache;
  }

  it('extracts regular templates, preserves executable permissions and reuses the cache', async () => {
    const archive = await createTarGzip([
      { name: 'package/package.json', data: '{"name":"@your-org/create"}' },
      { name: 'package/templates/' },
      { name: 'package/templates/empty.txt', data: '' },
      { name: 'package/templates/run.sh', data: '#!/bin/sh\n', attrs: { mode: '104755' } },
    ]);
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(new Uint8Array(archive)));
    mockCacheDir();
    const manifest = manifestFor('1.0.0');

    const dest = await ensureOrgPackageExtracted(manifest);
    expect(fs.readFileSync(path.join(dest, 'templates/run.sh'), 'utf8')).toBe('#!/bin/sh\n');
    expect(fs.readFileSync(path.join(dest, 'templates/empty.txt'), 'utf8')).toBe('');
    const posixMode =
      process.platform === 'win32'
        ? undefined
        : fs.statSync(path.join(dest, 'templates/run.sh')).mode & 0o7777;
    expect(posixMode).toBe(process.platform === 'win32' ? undefined : 0o755);
    expect(await ensureOrgPackageExtracted(manifest)).toBe(dest);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the archive-keyed cache apart from the layout older CLIs use', async () => {
    const archive = await createTarGzip([
      { name: 'package/package.json', data: '{"name":"@your-org/create"}' },
    ]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(archive)));
    const cache = mockCacheDir();
    const legacyDir = path.join(
      cache,
      'create-org',
      'registry.npmjs.org',
      '@your-org',
      'create',
      '1.0.0',
    );

    const dest = await ensureOrgPackageExtracted(manifestFor('1.0.0'));

    expect(dest.startsWith(path.join(cache, 'create-org', 'v2') + path.sep)).toBe(true);
    // An older CLI must still be able to create its version directory.
    expect(fs.existsSync(legacyDir)).toBe(false);
  });

  it.each(['manifest', 'extraction'])('rejects a compressed bomb during %s', async (operation) => {
    const archive = await createTarGzip([
      { name: 'package/package.json', data: '{"name":"@your-org/create"}' },
      { name: 'package/large.txt', data: new Uint8Array(2 * 1024 * 1024) },
    ]);
    expect(archive.byteLength).toBeLessThan(10_000);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(archive)));
    const cache = mockCacheDir();
    const manifest = manifestFor('1.0.0');

    await expect(
      operation === 'manifest'
        ? readPackageJsonFromTarball(manifest.tarballUrl)
        : ensureOrgPackageExtracted(manifest),
    ).rejects.toThrow(/decompressed.*limit/);

    const parent = path.dirname(
      resolveExtractionDir(path.join(cache, 'create-org', 'v2'), manifest),
    );
    const remaining = fs.existsSync(parent) ? fs.readdirSync(parent) : undefined;
    expect(remaining).toEqual(operation === 'extraction' ? [] : undefined);
  });

  it('counts entries outside the package root during manifest probing', async () => {
    const archive = await createTarGzip([
      { name: 'package/package.json', data: '{}' },
      ...Array.from({ length: 10_000 }, (_, i) => ({ name: `ignored/${i}`, data: '' })),
    ]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(archive)));
    await expect(readPackageJsonFromTarball(manifestFor('1.0.0').tarballUrl)).rejects.toThrow(
      /entry count limit/,
    );
  });
});
