import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import {
  collectBundledPackageNamesFromModuleIds,
  createCollectBundledPackagesPlugin,
  generateLicenseFile,
} from '../generate-license.ts';

const tempDirs: Array<string> = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-generate-license-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeFakePackage(
  rootDir: string,
  packageName: string,
  license = 'MIT',
  licenseText = `MIT License for ${packageName}`,
) {
  const packageDir = path.join(rootDir, 'node_modules', packageName);
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({ name: packageName, version: '1.0.0', license }),
  );
  fs.writeFileSync(path.join(packageDir, 'LICENSE'), licenseText);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('collectBundledPackageNamesFromModuleIds', () => {
  it('extracts scoped, unscoped, Windows, pnpm, and cwd-relative package names', () => {
    const packages = collectBundledPackageNamesFromModuleIds([
      '/repo/node_modules/.pnpm/picocolors@1.1.1/node_modules/picocolors/picocolors.js',
      '/repo/node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg/dist/index.mjs',
      String.raw`C:\repo\node_modules\@win\dep\index.cjs`,
      'node_modules/cwd-rel-pkg/index.js',
      'node_modules/@cwd-scope/rel-pkg/dist/index.js',
      '/repo/node_modules/query-pkg/index.js?commonjs-es-import',
      '/repo/node_modules/@query/pkg?commonjs-proxy',
    ]);

    expect(Array.from(packages).toSorted()).toEqual([
      '@cwd-scope/rel-pkg',
      '@query/pkg',
      '@scope/pkg',
      '@win/dep',
      'cwd-rel-pkg',
      'picocolors',
      'query-pkg',
    ]);
  });

  it('skips virtual modules, local sources, query-only paths, and dot-prefixed entries', () => {
    const packages = collectBundledPackageNamesFromModuleIds([
      '\0rolldown/runtime.js',
      '\0/repo/node_modules/virtual-pkg/index.js',
      '/repo/src/index.ts',
      '/repo/src/index.ts?from=/node_modules/in-query/index.js',
      '/repo/src/my_node_modules/fake-pkg/index.js',
      '/repo/node_modules/.pnpm/hidden/index.js',
      '/repo/node_modules/@scope/',
      '/repo/node_modules/@/invalid/index.js',
    ]);

    expect(Array.from(packages)).toEqual([]);
  });
});

describe('createCollectBundledPackagesPlugin', () => {
  it('collects package names from chunk.moduleIds into a Set or callback and ignores assets', () => {
    const collectedSet = new Set<string>();
    const setPlugin = createCollectBundledPackagesPlugin(collectedSet);

    const callbackPackages: Array<string> = [];
    const callbackPlugin = createCollectBundledPackagesPlugin((packages) => {
      callbackPackages.push(...packages);
    });

    const bundle = {
      'index.js': {
        type: 'chunk',
        moduleIds: [
          '\0rolldown/runtime.js',
          '/repo/src/index.ts',
          '/repo/node_modules/zod/index.js?commonjs-es-import',
          'node_modules/@clack/core/dist/index.mjs',
        ],
      },
      'asset.txt': {
        type: 'asset',
      },
    };

    setPlugin.generateBundle({}, bundle);
    callbackPlugin.generateBundle({}, bundle);

    expect(Array.from(collectedSet).toSorted()).toEqual(['@clack/core', 'zod']);
    expect(callbackPackages.toSorted()).toEqual(['@clack/core', 'zod']);
  });
});

describe('generateLicenseFile', () => {
  it('merges bundledPackageNames with fallback scans of modern and legacy module comments', () => {
    const rootDir = createTempDir();
    const distDir = path.join(rootDir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });

    const coreLicensePath = path.join(rootDir, 'ROOT_LICENSE');
    fs.writeFileSync(coreLicensePath, 'MIT License\n');

    writeFakePackage(rootDir, 'from-module-ids');
    writeFakePackage(rootDir, 'from-modern-comment');
    writeFakePackage(rootDir, 'from-cwd-comment');
    writeFakePackage(rootDir, '@scoped/from-json-comment');
    writeFakePackage(rootDir, 'from-legacy-region');
    writeFakePackage(rootDir, 'prose-ignored');

    // Simulate prebuilt copied chunks with modern `// <path>`, cwd-relative
    // `// node_modules/...`, JSON import attributes, legacy `//#region`, and
    // ordinary prose comments that must NOT trigger false positives.
    fs.writeFileSync(
      path.join(distDir, 'prebuilt.mjs'),
      [
        '// ../../../node_modules/.pnpm/from-modern-comment@1.0.0/node_modules/from-modern-comment/index.js',
        '// node_modules/from-cwd-comment/index.js',
        '// ../../node_modules/@scoped/from-json-comment/package.json with { type: "json" }',
        '//#region ../../node_modules/from-legacy-region/index.js',
        '// Check node_modules/prose-ignored/index.js for details',
        '// See https://example.com/node_modules/prose-ignored/index.js',
        '// node_modules/prose-ignored/index.js is loaded at runtime',
        'export const ok = true;',
      ].join('\n'),
    );

    const outputPath = path.join(rootDir, 'LICENSE');
    generateLicenseFile({
      title: 'Test license',
      packageName: 'TestPkg',
      outputPath,
      coreLicensePath,
      bundledPaths: [distDir],
      bundledPackageNames: ['from-module-ids'],
      resolveFrom: [rootDir],
    });

    const generated = fs.readFileSync(outputPath, 'utf8');
    expect(generated).toContain('## @scoped/from-json-comment');
    expect(generated).toContain('## from-cwd-comment');
    expect(generated).toContain('## from-legacy-region');
    expect(generated).toContain('## from-modern-comment');
    expect(generated).toContain('## from-module-ids');
    expect(generated).not.toContain('prose-ignored');
  });
});
