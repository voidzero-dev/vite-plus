import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  checkNpmPackageExists,
  detectPackageMetadata,
  fetchPublishedRelease,
  hasPackageManagerDeclaration,
} from '../package.ts';

// Pin the registry: getNpmRegistry reads the developer's real `.npmrc`, so
// the URL assertions below would fail for anyone using a mirror registry.
vi.mock(import('../npm-config.ts'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getNpmRegistry: () => 'https://registry.npmjs.org',
  };
});

describe('detectPackageMetadata', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-metadata-')));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['.', 'packages/app'])('does not load a PnP file when resolving from %s', (dir) => {
    const project = path.join(root, dir);
    fs.mkdirSync(project, { recursive: true });
    const pnpFile = path.join(root, '.pnp.cjs');
    fs.writeFileSync(
      pnpFile,
      'module.exports = { findPackageLocator: () => null, resolveToUnqualified() {} };',
    );

    expect(detectPackageMetadata(project, 'missing-vp-dependency')).toBeUndefined();
    // A loader that rejects this project would also return no metadata.
    expect(createRequire(import.meta.url).cache[pnpFile]).toBeUndefined();
  });

  it('reads a hoisted workspace manifest even when exports hide it and dist is missing', () => {
    const project = path.join(root, 'packages/app');
    const workspace = path.join(root, 'packages/lib');
    const installed = path.join(root, 'node_modules/lib');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(workspace);
    fs.mkdirSync(path.dirname(installed));
    fs.symlinkSync(workspace, installed, 'junction');
    fs.writeFileSync(
      path.join(workspace, 'package.json'),
      JSON.stringify({ name: 'lib', version: '1.2.3', exports: { import: './dist/index.js' } }),
    );

    expect(detectPackageMetadata(project, 'lib')).toEqual({
      name: 'lib',
      version: '1.2.3',
      path: installed,
    });
  });

  it('distinguishes a missing version from an unreadable manifest', () => {
    const installed = path.join(root, 'node_modules/lib');
    fs.mkdirSync(installed, { recursive: true });
    const manifest = path.join(installed, 'package.json');
    fs.writeFileSync(manifest, '{"name":"lib"}');
    expect(detectPackageMetadata(root, 'lib')).toEqual({
      name: 'lib',
      version: undefined,
      path: installed,
    });
    fs.writeFileSync(manifest, '{');
    expect(detectPackageMetadata(root, 'lib')).toBeUndefined();
  });
});

describe('checkNpmPackageExists', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns true when package exists (200)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
    expect(await checkNpmPackageExists('create-vite')).toBe(true);
  });

  it('returns false when package does not exist (404)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
    expect(await checkNpmPackageExists('create-vite-plus-app')).toBe(false);
  });

  it('returns true on network error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    expect(await checkNpmPackageExists('create-vite')).toBe(true);
  });

  it.each([
    ['create-vite@latest', 'create-vite'],
    ['x@1.0.0', 'x'],
  ])('strips version from unscoped package name %s', async (specifier, name) => {
    const mockFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));
    await checkNpmPackageExists(specifier);
    expect(mockFetch).toHaveBeenCalledWith(
      `https://registry.npmjs.org/${name}`,
      expect.objectContaining({ method: 'HEAD' }),
    );
  });

  it('strips version from scoped package name', async () => {
    const mockFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));
    await checkNpmPackageExists('@tanstack/create-start@latest');
    expect(mockFetch).toHaveBeenCalledWith(
      'https://registry.npmjs.org/@tanstack/create-start',
      expect.objectContaining({ method: 'HEAD' }),
    );
  });

  it('does not strip scope from scoped package without version', async () => {
    const mockFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));
    await checkNpmPackageExists('@tanstack/create-start');
    expect(mockFetch).toHaveBeenCalledWith(
      'https://registry.npmjs.org/@tanstack/create-start',
      expect.objectContaining({ method: 'HEAD' }),
    );
  });
});

describe('hasPackageManagerDeclaration', () => {
  it('detects both supported package manager declarations', () => {
    expect(hasPackageManagerDeclaration({ packageManager: 'pnpm@10.17.1' })).toBe(true);
    expect(
      hasPackageManagerDeclaration({
        devEngines: { packageManager: { name: 'pnpm', version: '10.17.1' } },
      }),
    ).toBe(true);
  });

  it('reports a lockfile-only manifest as declaration-less', () => {
    expect(hasPackageManagerDeclaration({})).toBe(false);
    expect(hasPackageManagerDeclaration({ devEngines: { runtime: { name: 'node' } } })).toBe(false);
  });

  it('treats an existing field as a declaration even when its value is malformed', () => {
    expect(hasPackageManagerDeclaration({ packageManager: null })).toBe(true);
    expect(hasPackageManagerDeclaration({ devEngines: { packageManager: null } })).toBe(true);
  });
});

describe('fetchPublishedRelease', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['create-app', 'create-app/latest'],
    ['create-app@next', 'create-app/next'],
    ['@scope/create@1.2.0', '@scope/create/1.2.0'],
  ])('reads the version and engines.node of %s', async (specifier, url) => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ version: '1.2.0', engines: { node: '>=24' } }));

    expect(await fetchPublishedRelease(specifier)).toEqual({ version: '1.2.0', nodeRange: '>=24' });
    expect(fetch.mock.calls.map(([input]) => input)).toEqual([`https://registry.npmjs.org/${url}`]);
  });

  it.each([
    ['the package declares no range', async () => Response.json({ name: 'create-app' })],
    ['the range is not a string', async () => Response.json({ engines: { node: 24 } })],
    ['the registry has no such version', async () => Response.json('not found', { status: 404 })],
    ['the answer is not JSON', async () => new Response('<html>')],
    [
      'the request fails',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('returns no range when %s', async (_, answer) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(answer);

    expect((await fetchPublishedRelease('create-app@^1')).nodeRange).toBeUndefined();
  });
});
