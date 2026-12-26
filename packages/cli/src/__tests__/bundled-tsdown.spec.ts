/** Checks of the tsdown bundle in `dist/tsdown`, which `build/bundle-tsdown.ts` writes. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import url from 'node:url';

import { init, parse } from 'es-module-lexer';
import { beforeAll, describe, expect, it } from 'vitest';

import corePkg from '../../../core/package.json' with { type: 'json' };
import cliPkg from '../../package.json' with { type: 'json' };

const cliDir = path.resolve(import.meta.dirname, '../..');
const distDir = path.join(cliDir, 'dist');
const tsdownDir = path.join(distDir, 'tsdown');
const cliRequire = createRequire(path.join(cliDir, 'package.json'));
// The copies that tsdown depends on are the ones in the bundle.
const tsdownRequire = createRequire(cliRequire.resolve('tsdown/package.json'));
const dtsPluginManifest = tsdownRequire.resolve('rolldown-plugin-dts/package.json');

/** The package specifiers that the modules of a directory import or require. */
function packageImports(directory: string, ignore?: RegExp): Set<string> {
  const files = fs
    .readdirSync(directory, { encoding: 'utf8', recursive: true })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => /\.[cm]?js$/.test(file) && !ignore?.test(file));
  return new Set(
    files
      .flatMap((file) => {
        const source = fs.readFileSync(path.join(directory, file), 'utf8');
        const imports = file.endsWith('.cjs') ? [] : parse(source, file)[0];
        const required = Array.from(
          source.matchAll(/^.*\brequire\(["']([^"'\n]+)["']\)/gm),
          (match) => (/^\s*(?:\*|\/\/)/.test(match[0]) ? null : match[1]),
        );
        return [imports.map((entry) => entry.specifier), required].flat();
      })
      .filter((name) => typeof name === 'string')
      .filter((name) => !/^[./]/.test(name) && !isBuiltin(name)),
  );
}

function runModule(source: string): string {
  return execFileSync(process.execPath, ['--input-type=module', '--eval', source], {
    cwd: cliDir,
    encoding: 'utf8',
  }).trim();
}

describe('bundled tsdown', () => {
  beforeAll(() => init());

  // The bundle finds Rolldown at run time. A static import of `vite` would load
  // all of Vite for each `vp pack`.
  it('imports neither Rolldown nor Vite', () => {
    const specifiers = [...packageImports(tsdownDir)];
    expect(specifiers).toContain('lightningcss');
    expect(
      specifiers.filter((name) => /^(?:rolldown|vite|@voidzero-dev)(?:\/|$)/.test(name)),
    ).toEqual([]);
  });

  it('exports the Rolldown of the active vite', () => {
    const source = `
import { build, VERSION } from 'vite/rolldown';
import { Rolldown } from 'vite-plus/pack';
console.log(Rolldown.build === build, Rolldown.VERSION === VERSION, typeof Rolldown.rolldown);
`;
    expect(runModule(source)).toBe('true true function');
  });

  // A synchronous `require` of a module that a parallel import still loads fails.
  it.each([
    ['vite first', ['vite', 'vite-plus/pack']],
    ['vite last', ['vite-plus/pack', 'vite']],
    [
      'the Rolldown entries of vite first',
      ['vite/rolldown', 'vite/rolldown/experimental', 'vite-plus/pack'],
    ],
  ])('loads in parallel with %s', (_, modules) => {
    const source = `
const [...loaded] = await Promise.all(${JSON.stringify(modules)}.map((name) => import(name)));
console.log(loaded.length);
`;
    expect(runModule(source)).toBe(String(modules.length));
  });

  it('loads through require', () => {
    const source = `
import { createRequire, isBuiltin } from 'node:module';
console.log(typeof createRequire(import.meta.url)('vite-plus/pack').build);
`;
    expect(runModule(source)).toBe('function');
  });

  it('should include esm-shims.js in dist for tsdown shims support', async () => {
    const shimsPath = path.join(distDir, 'esm-shims.js');
    expect(fs.existsSync(shimsPath), `${shimsPath} should exist`).toBe(true);

    // tsdown's `shims` option injects named imports of these bindings into user bundles.
    expect(await import(url.pathToFileURL(shimsPath).href)).toMatchObject({
      __dirname: distDir,
      __filename: shimsPath,
    });
  });

  it('publishes the client declarations of the bundled version for pack/client', () => {
    const reference = fs.readFileSync(path.join(distDir, 'pack-client.d.ts'), 'utf8');
    expect(reference).toBe('/// <reference path="./tsdown/client.d.ts" />\n');
    expect(fs.readFileSync(path.join(tsdownDir, 'client.d.ts'), 'utf8')).toBe(
      fs.readFileSync(cliRequire.resolve('tsdown/client'), 'utf8'),
    );
  });

  it('exposes tsdown/internal for vp pack', () => {
    // `vp pack` expands `pack.workspace` with these functions.
    const exportList =
      /export \{[^}]*\bcreateConcurrencyExecutor\b[^}]*\bresolveWorkspace\b[^}]*\}/;
    for (const file of ['internal.js', 'internal.d.ts']) {
      expect(fs.readFileSync(path.join(tsdownDir, file), 'utf8')).toMatch(exportList);
    }
  });

  it('keeps the native Yuku package and its utilities external', () => {
    const specifiers = packageImports(tsdownDir);
    expect(specifiers).toContain('yuku');
    expect(specifiers).toContain('yuku/utils');
  });

  it('pins Yuku to the version used by the bundled dts plugin', () => {
    const { version } = createRequire(dtsPluginManifest)('yuku/package.json');
    expect(cliPkg.dependencies.yuku).toBe(version);
    expect(cliRequire('yuku/package.json').version).toBe(version);
  });

  it('shares the dependencies that core also ships', () => {
    // One installed copy serves Vite and the bundled `@tsdown/css`.
    expect(cliPkg.dependencies.postcss).toBe(corePkg.dependencies.postcss);
    expect(cliPkg.dependencies.lightningcss).toBe(corePkg.dependencies.lightningcss);
  });

  // The bundle resolves these packages from `vite-plus` at run time, so isolated
  // installs such as pnpm's global virtual store need them in its manifest.
  it('declares the peers of the bundled packages as optional', () => {
    const upstream = [cliRequire('tsdown/package.json'), cliRequire(dtsPluginManifest)];
    const provided = ['@tsdown/css', '@tsdown/exe', 'rolldown', 'tsrs'];
    const peers = upstream
      .flatMap((pkg) => Object.keys(pkg.peerDependencies))
      .filter((name) => !provided.includes(name));
    expect(peers).toContain('typescript');
    expect(peers).toContain('vue-tsc');
    for (const name of [...peers, 'less', 'sass', 'sass-embedded', 'stylus']) {
      // npm rejects an install when an optional peer range of a direct dependency
      // does not match, so the manifest accepts every version.
      expect(cliPkg.peerDependencies).toHaveProperty([name], '*');
      expect(cliPkg.peerDependenciesMeta).toHaveProperty([name], { optional: true });
    }
    for (const name of [...provided, ...Object.keys(cliPkg.dependencies)]) {
      expect(cliPkg.peerDependencies).not.toHaveProperty([name]);
    }
  });

  // tsdown keeps peers external, but a user project does not install the
  // optional ones. The CLI entries must bundle a peer that they use themselves.
  it('keeps the peers of the bundle out of the CLI entries', () => {
    const specifiers = [...packageImports(distDir, /^(?:client|test|tsdown)\//)];
    expect(specifiers).toContain('vite');
    const provided = new Set([
      ...Object.keys(cliPkg.dependencies),
      // A project with a schema installs these.
      'varlock',
      '@varlock/cloudflare-integration',
    ]);
    const undeclared = specifiers.filter((specifier) => {
      const name = specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
      return !specifier.startsWith('#') && !provided.has(name);
    });
    expect(undeclared).toEqual([]);
  });
});
