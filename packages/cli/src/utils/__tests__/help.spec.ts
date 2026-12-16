import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { findLocalDocumentation, renderCliDoc } from '../help.ts';

describe('renderCliDoc', () => {
  it('renders usage, rows, and sections with stable spacing', () => {
    const output = renderCliDoc(
      {
        usage: 'vp demo <name>',
        summary: 'Create a demo project.',
        sections: [
          {
            title: 'Arguments',
            rows: [
              {
                label: '<name>',
                description: ['Project name', 'Must be kebab-case'],
              },
            ],
          },
          {
            title: 'Options',
            rows: [{ label: '-h, --help', description: 'Print help' }],
          },
          {
            title: 'Examples',
            lines: ['  vp demo my-app'],
          },
        ],
      },
      { color: false },
    );

    expect(output).toMatchInlineSnapshot(`
      "Usage: vp demo <name>

      Create a demo project.

      Arguments:
        <name>  Project name
                Must be kebab-case

      Options:
        -h, --help  Print help

      Examples:
        vp demo my-app
      "
    `);
  });

  it('renders section-only documents without usage prelude', () => {
    const output = renderCliDoc(
      {
        sections: [
          {
            title: 'Package Versions',
            rows: [{ label: 'global vite-plus', description: 'v0.1.0' }],
          },
        ],
      },
      { color: false },
    );

    expect(output).toMatchInlineSnapshot(`
      "Package Versions:
        global vite-plus  v0.1.0
      "
    `);
  });

  it('aligns wrapped help text within the terminal width', () => {
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 40 });

    try {
      const output = renderCliDoc(
        {
          sections: [
            {
              title: 'Details',
              lines: ['  * `all`  - Include every category except one.'],
            },
            {
              title: 'Options',
              rows: [
                {
                  label: '--config=<path>',
                  description: 'Override the configuration file used for import resolution.',
                },
              ],
            },
          ],
        },
        { color: false },
      );

      expect(output).toMatchInlineSnapshot(`
        "Details:
          * \`all\`  - Include every category
          except one.

        Options:
          --config=<path>  Override the
                           configuration
                           file used for
                           import
                           resolution.
        "
      `);
    } finally {
      Reflect.deleteProperty(process.stdout, 'columns');
    }
  });

  it('renders documentation footer when present', () => {
    const output = renderCliDoc({
      usage: 'vp demo',
      documentationUrl: 'https://viteplus.dev/guide/demo',
      sections: [{ title: 'Arguments', rows: [{ label: '<name>', description: 'Project name' }] }],
    });

    const plain = stripVTControlCharacters(output);
    expect(plain).toContain('Documentation: https://viteplus.dev/guide/demo\n');
    expect(plain).not.toContain('(local:');
  });

  it('renders local documentation path alongside documentation url when present', () => {
    const output = renderCliDoc({
      usage: 'vp demo',
      documentationUrl: 'https://viteplus.dev/guide/demo',
      localDocumentation: 'node_modules/vite-plus/docs/guide/demo.md',
      sections: [{ title: 'Arguments', rows: [{ label: '<name>', description: 'Project name' }] }],
    });

    expect(stripVTControlCharacters(output)).toContain(
      'Documentation: https://viteplus.dev/guide/demo (local: node_modules/vite-plus/docs/guide/demo.md)\n',
    );
  });

  it('renders inline example comments in a muted color', () => {
    const noColor = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    vi.stubEnv('FORCE_COLOR', '1');

    try {
      const output = renderCliDoc({
        sections: [
          {
            title: 'Examples',
            lines: ['  vp exec node --version  # Run local node'],
          },
        ],
      });

      expect(output).toContain('\u001B[90m # Run local node\u001B[39m');
    } finally {
      vi.unstubAllEnvs();
      if (noColor !== undefined) {
        process.env.NO_COLOR = noColor;
      }
    }
  });
});

describe('findLocalDocumentation', () => {
  it('resolves local docs at project root, from nested workspace subdirs, and ignores bare node_modules without package.json', () => {
    const missingRoot = mkdtempSync(path.join(tmpdir(), 'vp-help-docs-missing-'));
    const bareRoot = mkdtempSync(path.join(tmpdir(), 'vp-help-docs-bare-'));
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'vp-help-docs-project-'));
    try {
      expect(findLocalDocumentation('/guide/lint', missingRoot)).toBeUndefined();

      const bareGuideDir = path.join(bareRoot, 'node_modules', 'vite-plus', 'docs', 'guide');
      const bareNestedDir = path.join(bareRoot, 'work', 'case');
      mkdirSync(bareGuideDir, { recursive: true });
      mkdirSync(bareNestedDir, { recursive: true });
      writeFileSync(path.join(bareGuideDir, 'lint.md'), '# Lint\n');
      expect(findLocalDocumentation('/guide/lint', bareRoot)).toBeUndefined();
      expect(findLocalDocumentation('/guide/lint', bareNestedDir)).toBeUndefined();

      const guideDir = path.join(projectRoot, 'node_modules', 'vite-plus', 'docs', 'guide');
      const nestedDir = path.join(projectRoot, 'packages', 'app');
      mkdirSync(guideDir, { recursive: true });
      mkdirSync(nestedDir, { recursive: true });
      writeFileSync(path.join(projectRoot, 'package.json'), '{}');
      writeFileSync(path.join(guideDir, 'lint.md'), '# Lint\n');

      expect(findLocalDocumentation('/guide/lint', projectRoot)).toBe(
        'node_modules/vite-plus/docs/guide/lint.md',
      );
      expect(findLocalDocumentation('/guide/lint', nestedDir)).toBe(
        '../../node_modules/vite-plus/docs/guide/lint.md',
      );
      expect(findLocalDocumentation('/guide/nonexistent', nestedDir)).toBeUndefined();
    } finally {
      rmSync(missingRoot, { recursive: true, force: true });
      rmSync(bareRoot, { recursive: true, force: true });
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
