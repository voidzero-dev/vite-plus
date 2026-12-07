import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import url from 'node:url';

import type { SgNode } from '@ast-grep/napi';
import { Lang, parse as parseAst } from '@ast-grep/napi';
import type { Plugin } from '@voidzero-dev/vite-plus-core';
import { transformWithOxc } from '@voidzero-dev/vite-plus-core';
import { build } from '@voidzero-dev/vite-plus-core/rolldown';
import { init, parse } from 'es-module-lexer';
import { glob } from 'tinyglobby';
import { satisfies } from 'verkit';
import { describe, expect, it } from 'vite-plus/test';

import corePkg from '../package.json' with { type: 'json' };

const coreDir = path.resolve(import.meta.dirname, '..');
const distDir = path.join(coreDir, 'dist');

const referenceContexts = new Set<ReturnType<SgNode['kind']>>([
  'import_statement',
  'export_statement',
  'call_expression',
  'new_expression',
  'variable_declarator',
  'pair',
  'expression_statement',
]);

function referenceContext(node: SgNode): string {
  let parent = node.parent();
  while (parent && !referenceContexts.has(node.kind())) {
    node = parent;
    parent = node.parent();
  }
  return node.text().replaceAll(/\s+/g, ' ');
}

describe('build artifacts', () => {
  it('snapshots remaining Rolldown package names and their uses in all built code', async () => {
    const files = (await glob('**/*.{js,mjs,cjs,ts,mts,cts}', { cwd: distDir })).toSorted();
    expect(files.length).toBeGreaterThan(0);
    const references: Array<{ file: string; code: string }> = [];

    for (const file of files) {
      const source = fs.readFileSync(path.join(distDir, file), 'utf8');
      const lang = /\.[cm]?ts$/.test(file) ? Lang.TypeScript : Lang.JavaScript;
      const root = parseAst(lang, source).root();
      const record = (node: SgNode) => {
        references.push({
          file: file.replace(/-[\w-]{8}(?=(?:\.d)?\.[cm]?[jt]s$)/, '-[hash]'),
          code: referenceContext(node),
        });
      };

      // Inspect literals, not only imports: require.resolve, import.meta.resolve,
      // templates, and new resolution APIs must not bypass this check. Comments
      // are excluded by the parser. Native @rolldown/binding-* packages have a
      // separate release rewrite and coverage in rewrite-rolldown-binding.spec.ts.
      const literals = root.findAll({
        rule: { any: [{ kind: 'string' }, { kind: 'template_string' }] },
      });
      for (const literal of literals) {
        if (
          !/^(?:rolldown|@rolldown\/pluginutils)(?:\/|$|\$\{)/.test(literal.text().slice(1, -1))
        ) {
          continue;
        }
        record(literal);

        // The browser-import matching constant is intentional. Snapshot its uses
        // too, so restoring import.meta.resolve(ROLLDOWN_DEV_RUNTIME_ENTRY) fails
        // even though the declaration itself has not changed. Follow aliases.
        const declaration = literal.parent();
        const name = declaration?.kind() === 'variable_declarator' && declaration.field('name');
        if (!name || name.kind() !== 'identifier') {
          continue;
        }
        const bindings = new Set([name.text()]);
        const identifiers = root.findAll({ rule: { kind: 'identifier' } });
        for (const binding of bindings) {
          for (const identifier of identifiers) {
            if (identifier.text() !== binding) {
              continue;
            }
            const parent = identifier.parent();
            if (
              parent?.kind() === 'variable_declarator' &&
              parent.field('name')?.text() === binding
            ) {
              continue;
            }
            record(identifier);
            if (parent?.kind() === 'variable_declarator') {
              const alias = parent.field('name');
              if (alias?.kind() === 'identifier') {
                bindings.add(alias.text());
              }
            }
          }
        }
      }
    }

    // Only CLI branding, embedded package metadata, and the browser import that
    // Vite rewrites before serving may remain. New entries require review;
    // do not accept a snapshot containing an unresolved Node package lookup.
    expect(references).toMatchSnapshot();
  });

  it('accepts the bundled Oxc source map as a Vite plugin transform result', async () => {
    const plugin = {
      name: 'oxc-transform',
      resolveId(id) {
        return id;
      },
      load() {
        return 'export const answer: number = 42';
      },
      async transform(code, id) {
        const result = await transformWithOxc(code, id, { sourcemap: true });
        return { code: result.code, map: result.map };
      },
    } satisfies Plugin;

    const { output } = await build({
      input: 'entry.ts',
      plugins: [plugin],
      output: { dir: '.', sourcemap: true },
      write: false,
    });
    expect(output[0].map?.sources).toEqual(['entry.ts']);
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

  it('should include tsdown client.d.ts in dist/tsdown for pack/client support', () => {
    const clientPath = path.join(distDir, 'tsdown/client.d.ts');
    expect(fs.existsSync(clientPath), `${clientPath} should exist`).toBe(true);

    // `vite-plus/pack/client` must publish the declarations of the tsdown version core bundles.
    expect(fs.readFileSync(clientPath, 'utf8')).toBe(
      fs.readFileSync(path.join(coreDir, 'node_modules/tsdown/client.d.ts'), 'utf8'),
    );
  });

  it('should include the Vite bin script pointing at the bundled CLI', () => {
    const binPath = path.join(distDir, 'vite/bin/vite.js');
    expect(fs.existsSync(binPath), `${binPath} should exist`).toBe(true);

    const content = fs.readFileSync(binPath, 'utf8');
    expect(content).toContain(`import('../node/cli.js')`);
    expect(fs.existsSync(path.resolve(path.dirname(binPath), '../node/cli.js'))).toBe(true);
  });

  it('keeps the native Yuku package and its utilities external', async () => {
    await init();
    const tsdownDir = path.join(distDir, 'tsdown');
    const imports = fs.readdirSync(tsdownDir).flatMap((file) => {
      if (!file.endsWith('.js')) {
        return [];
      }
      const [imports] = parse(fs.readFileSync(path.join(tsdownDir, file), 'utf8'));
      return imports.map((entry) => entry.specifier);
    });
    expect(imports).toContain('yuku');
    expect(imports).toContain('yuku/utils');
  });

  it('pins Yuku to the version used by the bundled dts plugin', () => {
    const coreRequire = createRequire(path.join(coreDir, 'package.json'));
    const pkg = coreRequire('./package.json');
    const tsdownRequire = createRequire(coreRequire.resolve('tsdown/package.json'));
    const pluginRequire = createRequire(tsdownRequire.resolve('rolldown-plugin-dts/package.json'));
    const yukuVersion = pluginRequire('yuku/package.json').version;

    expect(pkg.dependencies.yuku).toBe(yukuVersion);
    expect(coreRequire('yuku/package.json').version).toBe(yukuVersion);
  });

  // The bundled dts plugin resolves `vue-tsc`, `@volar/typescript` and
  // `@vue/language-core` from core at runtime,
  // so isolated installs such as pnpm's global virtual store need core to
  // declare them. The plugin also loads `tsrs`, which core does not declare
  // (see the tests below).
  it('should declare the peers of the bundled rolldown-plugin-dts as optional', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(coreDir, 'package.json'), 'utf8'));
    // Read the copy that tsdown depends on, which is the one bundled into dist/tsdown.
    const tsdownPkgPath = fs.realpathSync(path.join(coreDir, 'node_modules/tsdown/package.json'));
    const dtsPkg = createRequire(tsdownPkgPath)('rolldown-plugin-dts/package.json');

    // `rolldown` is bundled into core, so it must not be a peer.
    expect(pkg.peerDependencies).not.toHaveProperty('rolldown');
    const peers = Object.keys(dtsPkg.peerDependencies).filter(
      (name) => name !== 'rolldown' && name !== 'tsrs',
    );
    expect(peers).toContain('vue-tsc');
    for (const name of peers) {
      expect(pkg.peerDependencies).toHaveProperty([name]);
      expect(pkg.peerDependenciesMeta).toHaveProperty([name], { optional: true });
    }
  });

  // pnpm resolves core's peers from the package that depends on core. A peer
  // that `vite-plus` ships as a dependency resolves for the core under
  // `vite-plus`, but not for a direct `vite` alias to core. One workspace then
  // gets two core variants and two Vitest instances (#3742).
  it('declares no peer that vite-plus ships as a dependency', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(coreDir, 'package.json'), 'utf8'));
    const cliPkg = JSON.parse(
      fs.readFileSync(path.join(coreDir, '..', 'cli', 'package.json'), 'utf8'),
    );
    const shared = Object.keys(pkg.peerDependencies).filter((name) => name in cliPkg.dependencies);
    expect(shared).toEqual([]);
  });

  // `vite-plus` ships `tsrs` for lint, check, and pack, so core does not install
  // a second copy. The bundled declaration plugin reads the `tsrs` URL that
  // `vite-plus/pack` registers.
  it('leaves tsrs to vite-plus', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(coreDir, 'package.json'), 'utf8'));
    for (const field of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'peerDependenciesMeta',
    ]) {
      expect(pkg[field], field).not.toHaveProperty('tsrs');
    }

    const tsdownDir = path.join(distDir, 'tsdown');
    const wired = fs
      .readdirSync(tsdownDir)
      .filter(
        (file) =>
          file.endsWith('.js') &&
          fs
            .readFileSync(path.join(tsdownDir, file), 'utf8')
            .includes('globalThis[Symbol.for("vite-plus:tsrs-module-url")]?.()'),
      );
    expect(wired).toHaveLength(1);
  });

  it('accepts the native TypeScript beta and existing stable compilers as peers', () => {
    const range = corePkg.peerDependencies.typescript;
    for (const version of ['5.9.3', '6.0.3', '7.0.2', '7.1.0-beta']) {
      expect(satisfies(version, range)).toBe(true);
    }
    expect(satisfies('7.2.0-beta', range)).toBe(false);
  });
});
