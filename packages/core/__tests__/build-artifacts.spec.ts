import fs from 'node:fs';
import path from 'node:path';

import type { SgNode } from '@ast-grep/napi';
import { Lang, parse as parseAst } from '@ast-grep/napi';
import type { Plugin } from '@voidzero-dev/vite-plus-core';
import { transformWithOxc } from '@voidzero-dev/vite-plus-core';
import { build } from '@voidzero-dev/vite-plus-core/rolldown';
import { glob } from 'tinyglobby';
import { describe, expect, it } from 'vite-plus/test';

import vitePkg from '../../../vite/packages/vite/package.json' with { type: 'json' };
import cliPkg from '../../cli/package.json' with { type: 'json' };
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

  it('should include the Vite bin script pointing at the bundled CLI', () => {
    const binPath = path.join(distDir, 'vite/bin/vite.js');
    expect(fs.existsSync(binPath), `${binPath} should exist`).toBe(true);

    const content = fs.readFileSync(binPath, 'utf8');
    expect(content).toContain(`import('../node/cli.js')`);
    expect(fs.existsSync(path.resolve(path.dirname(binPath), '../node/cli.js'))).toBe(true);
  });

  // pnpm resolves core's peers from the package that depends on core. A peer
  // that `vite-plus` ships as a dependency resolves for the core under
  // `vite-plus`, but not for a direct `vite` alias to core. One workspace then
  // gets two core variants and two Vitest instances (#3742).
  it('declares no peer that vite-plus ships as a dependency', () => {
    const shared = Object.keys(corePkg.peerDependencies).filter(
      (name) => name in cliPkg.dependencies,
    );
    expect(shared).toEqual([]);
  });

  it('declares only the peers of the bundled Vite', () => {
    // The bundled tsdown and its peers belong to `vite-plus`.
    expect(corePkg.peerDependencies).toEqual(vitePkg.peerDependencies);
    expect(corePkg.peerDependenciesMeta).toEqual(vitePkg.peerDependenciesMeta);
  });
});
