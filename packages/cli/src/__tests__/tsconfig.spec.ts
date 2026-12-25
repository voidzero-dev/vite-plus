import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  findTsconfigFilesWithBaseUrl,
  fixBaseUrlInTsconfig,
  hasBaseUrlInTsconfig,
} from '../utils/tsconfig.ts';

const tempDirs: Array<string> = [];
const originalVpCliBin = process.env.VP_CLI_BIN;

function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-tsconfig-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (originalVpCliBin === undefined) {
    delete process.env.VP_CLI_BIN;
  } else {
    process.env.VP_CLI_BIN = originalVpCliBin;
  }
});

function writeFiles(dir: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
}

function readFiles(dir: string, files: Record<string, string>) {
  return Object.fromEntries(
    Object.keys(files).map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]),
  );
}

/** Use a fixer that copies `repo` to `input`, writes `output`, and then runs `script`. */
function useFixer(dir: string, output: Record<string, string>, script = '') {
  const fixerPath = path.join(dir, 'fixer.mjs');
  fs.writeFileSync(
    fixerPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const repo = ${JSON.stringify(path.join(dir, 'repo'))};
fs.cpSync(repo, ${JSON.stringify(path.join(dir, 'input'))}, { recursive: true });
for (const [name, text] of Object.entries(${JSON.stringify(output)})) {
  fs.writeFileSync(path.join(repo, name), text);
}
${script}
`,
  );
  fs.chmodSync(fixerPath, 0o755);
  process.env.VP_CLI_BIN = fixerPath;
}

describe('hasBaseUrlInTsconfig', () => {
  it('detects baseUrl in JSONC tsconfig files', () => {
    const projectPath = createTempDir();
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.json'),
      `{
  "compilerOptions": {
    // Laravel starter tsconfig files commonly keep generated comments.
    "moduleResolution": "bundler",
    "baseUrl": ".",
  }
}
`,
    );

    expect(hasBaseUrlInTsconfig(projectPath)).toBe(true);
  });

  it('returns false when baseUrl is only present in a comment', () => {
    const projectPath = createTempDir();
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.json'),
      `{
  "compilerOptions": {
    // "baseUrl": ".",
    "moduleResolution": "bundler"
  }
}
`,
    );

    expect(hasBaseUrlInTsconfig(projectPath)).toBe(false);
  });

  it('treats null baseUrl as absent', () => {
    const projectPath = createTempDir();
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: null } }),
    );

    expect(hasBaseUrlInTsconfig(projectPath)).toBe(false);
    expect(findTsconfigFilesWithBaseUrl(projectPath)).toEqual([]);
  });

  it('detects baseUrl in secondary tsconfig files', () => {
    const projectPath = createTempDir();
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'bundler' } }),
    );
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.app.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
    );

    expect(hasBaseUrlInTsconfig(projectPath)).toBe(true);
  });

  it('returns tsconfig files that contain baseUrl', () => {
    const projectPath = createTempDir();
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'bundler' } }),
    );
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.app.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
    );

    expect(findTsconfigFilesWithBaseUrl(projectPath)).toEqual([
      path.join(projectPath, 'tsconfig.app.json'),
    ]);
  });

  it('fixes every tsconfig file that contains baseUrl', async () => {
    const projectPath = createTempDir();
    const fixerPath = path.join(projectPath, 'fix-baseurl.mjs');
    const invocationsPath = path.join(projectPath, 'fix-invocations.json');
    fs.writeFileSync(
      fixerPath,
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const target = process.argv.at(-1);
const invocationsPath = path.join(process.cwd(), 'fix-invocations.json');
const invocations = fs.existsSync(invocationsPath)
  ? JSON.parse(fs.readFileSync(invocationsPath, 'utf8'))
  : [];
invocations.push(target);
fs.writeFileSync(invocationsPath, JSON.stringify(invocations));

const tsconfigPath = path.resolve(process.cwd(), target);
const text = fs.readFileSync(tsconfigPath, 'utf8');
fs.writeFileSync(tsconfigPath, text.replace(/\\n\\s*"baseUrl": "\\.",?/, ''));
`,
    );
    fs.chmodSync(fixerPath, 0o755);
    process.env.VP_CLI_BIN = fixerPath;
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.json'),
      `{
  "compilerOptions": {
    "moduleResolution": "bundler"
  }
}
`,
    );
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.app.json'),
      `{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": { "@/*": ["./src/*"] }
  }
}
`,
    );
    fs.writeFileSync(
      path.join(projectPath, 'tsconfig.node.json'),
      `{
  "compilerOptions": {
    "baseUrl": ".",
    "types": ["node"]
  }
}
`,
    );

    await expect(fixBaseUrlInTsconfig(projectPath)).resolves.toBe('fixed');

    const invocations: unknown = JSON.parse(fs.readFileSync(invocationsPath, 'utf8'));
    if (!Array.isArray(invocations)) {
      throw new TypeError('Expected an invocation list');
    }
    expect(new Set(invocations)).toEqual(new Set(['tsconfig.app.json', 'tsconfig.node.json']));
    expect(invocations).toHaveLength(2);
    expect(hasBaseUrlInTsconfig(projectPath)).toBe(false);
  });

  it('lets the fixer find the commas at the end of objects', async () => {
    const dir = createTempDir();
    const repo = path.join(dir, 'repo');
    const text =
      '{ "compilerOptions": { "baseUrl": "." /* a */, "paths": { "a": ["b"] // b, c\n, }, "strict": true /* d */ , } /* e */, }';
    const files = { 'app/tsconfig.json': text, 'tsconfig.other.json': text };
    const output = { 'app/tsconfig.json': '{ "compilerOptions": {} }' };
    writeFiles(repo, { 'package.json': '{}', ...files });
    useFixer(dir, output);

    await expect(fixBaseUrlInTsconfig(path.join(repo, 'app'), { silent: true })).resolves.toBe(
      'fixed',
    );

    const input =
      '{ "compilerOptions": { "baseUrl": "." /* a */, "paths": { "a": ["b"], // b, c\n }, "strict": true, /* d */  }, /* e */ }';
    expect(readFiles(path.join(dir, 'input'), files)).toEqual({
      'app/tsconfig.json': input,
      'tsconfig.other.json': input,
    });
    expect(readFiles(repo, files)).toEqual({ ...files, ...output });
  });

  it('does not write a config if the fixer finds its commas', async () => {
    const dir = createTempDir();
    const files = {
      'tsconfig.json':
        '{ "compilerOptions": { "strict": true /* a */, "lib": [] , "baseUrl": "." /* b */ } }',
      'tsconfig.trailing.json':
        '{ "compilerOptions": { "strict": true /* a */, "lib": [], /* b */ } , }',
      'tsconfig.invalid.json': '{ "compilerOptions": { "lib": [] /* a */, } } }',
      'node_modules/dep/tsconfig.json': '{ "compilerOptions": { "lib": [] /* a */, } }',
    };
    const repo = path.join(dir, 'repo');
    writeFiles(repo, { 'package.json': '{}', ...files });
    const latin1 = Buffer.from('{ "compilerOptions": { "lib": [] /* \u00E9 */, } }', 'latin1');
    fs.writeFileSync(path.join(repo, 'tsconfig.latin1.json'), latin1);
    fs.writeFileSync(
      path.join(repo, 'tsconfig.extends.json'),
      '{ "extends": "dep/tsconfig.json" }',
    );
    useFixer(dir, { 'tsconfig.json': '{}' });

    await expect(fixBaseUrlInTsconfig(repo, { silent: true })).resolves.toBe('fixed');

    expect(readFiles(path.join(dir, 'input'), files)).toEqual(files);
    expect(fs.readFileSync(path.join(dir, 'input/tsconfig.latin1.json'))).toEqual(latin1);
  });

  it.each([
    {
      name: 'after another option',
      output: String.raw`{ "compilerOptions": { "outDir": "a\",,", /* b, */ , // c,,
        "lib": [",", ","] } }`,
      expected: String.raw`{ "compilerOptions": { "outDir": "a\",,", /* b, */  // c,,
        "lib": [",", ","] } }`,
    },
    {
      name: 'before the first option',
      output: '\uFEFF{ "compilerOptions": { /* a */, "paths": {}, } }',
      expected: '\uFEFF{ "compilerOptions": { /* a */ "paths": {}, } }',
    },
  ])('removes the extra comma that the fixer leaves $name', async ({ output, expected }) => {
    const dir = createTempDir();
    const files = { 'tsconfig.json': '{ "compilerOptions": { "baseUrl": "." } }' };
    writeFiles(path.join(dir, 'repo'), files);
    useFixer(dir, { 'tsconfig.json': output });

    await expect(fixBaseUrlInTsconfig(path.join(dir, 'repo'), { silent: true })).resolves.toBe(
      'fixed',
    );

    expect(readFiles(path.join(dir, 'repo'), files)).toEqual({ 'tsconfig.json': expected });
  });

  it.each<{ status: string; output: Record<string, string>; script: string }>([
    { status: 'fixed', output: { 'tsconfig.json': '{}' }, script: '' },
    { status: 'failed', output: {}, script: 'process.exit(1);' },
  ])(
    'keeps edits that are saved while the fixer runs: $status',
    async ({ status, output, script }) => {
      const dir = createTempDir();
      const repo = path.join(dir, 'repo');
      writeFiles(repo, {
        'package.json': '{}',
        'tsconfig.json': '{ "compilerOptions": { "baseUrl": "." } }',
        'tsconfig.deleted.json': '{ "compilerOptions": { "lib": [] /* a */, } }',
        'packages/a/tsconfig.json': '{ "compilerOptions": { "strict": false /* a */, } }',
        'packages/b/tsconfig.json': '{ "compilerOptions": { "baseUrl": "." } }',
        'packages/c/tsconfig.json': '{ "compilerOptions": { "strict": false /* a */, } }',
      });
      const edits = {
        'packages/a/tsconfig.json': '{ "compilerOptions": { "strict": true /* a, b */, } }',
        'packages/b/tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "lib": [] } }',
        'packages/c/tsconfig.json': '{ "compilerOptions": { "strict": true, /* a */ "lib": ',
      };
      useFixer(
        dir,
        { ...output, ...edits },
        `fs.rmSync(path.join(repo, 'tsconfig.deleted.json'), { force: true }); ${script}`,
      );

      await expect(fixBaseUrlInTsconfig(repo, { silent: true })).resolves.toBe(status);

      expect(readFiles(repo, edits)).toEqual(edits);
    },
  );

  it('puts back the commas if the fixer cannot start', async () => {
    const dir = createTempDir();
    const files = {
      'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "lib": [] /* a */, } }',
    };
    writeFiles(path.join(dir, 'repo'), files);
    process.env.VP_CLI_BIN = path.join(dir, 'missing');

    await expect(fixBaseUrlInTsconfig(path.join(dir, 'repo'), { silent: true })).resolves.toBe(
      'failed',
    );

    expect(readFiles(path.join(dir, 'repo'), files)).toEqual(files);
  });

  it('finds all configs that the fixer can change', async () => {
    const dir = createTempDir();
    const repo = path.join(dir, 'repo');
    const options = '"compilerOptions": { "lib": [] /* a */, }';
    const files = {
      'app/tsconfig.json': `{
        "extends": ["../base/tsconfig", "self/base/own", "#config", "..", "dep/tsconfig"],
        "references": [{ "path": "./lib/config.json" }, { "path": "..\\\\win" }],
        "compilerOptions": { "baseUrl": ".", "strict": true /* a */, }
      }`,
      'app/base/own.json': `{ ${options} }`,
      'app/base/imports.json': `{ ${options} }`,
      'app/lib/config.json': String.raw`{ "extends": "..\\..\\base\\windows", ${options} }`,
      'win/tsconfig.json': `{ ${options} }`,
      'app/test/tsconfig.test.json': `{ ${options} }`,
      'base/tsconfig.json': `{ "extends": "./strict", ${options} }`,
      'base/strict.json': `{ ${options} }`,
      'base/windows.json': `\uFEFF{ ${options} }`,
      'base/dep.json': `{ "extends": "../lib/strict", ${options} }`,
      'lib/strict.json': `{ "extends": ".", ${options} }`,
      'lib/tsconfig.json': `{ ${options} }`,
      'app/TSConfig.upper.json': '{ "compilerOptions": { "baseUrl": ".", "lib": [] /* a */, } }',
      'tsconfig.json': `{ ${options} }`,
    };
    writeFiles(repo, {
      ...files,
      'app/node_modules/dep/tsconfig.json': '{ "extends": "../../../base/dep.json" }',
      'app/package.json': JSON.stringify({
        name: 'self',
        exports: { './*': './*.json' },
        imports: { '#config': './base/imports.json' },
      }),
    });
    // For TypeScript, `..` is the folder, not this file.
    fs.writeFileSync(`${repo}.json`, '{}');
    fs.symlinkSync(repo, path.join(repo, 'app/repo'));
    fs.symlinkSync('base/own.json', path.join(repo, 'app/tsconfig.link.json'));
    useFixer(dir, {}, 'process.exit(1);');

    await expect(fixBaseUrlInTsconfig(path.join(repo, 'app'), { silent: true })).resolves.toBe(
      'failed',
    );

    const input = readFiles(path.join(dir, 'input'), files);
    for (const [name, text] of Object.entries(files)) {
      expect(input[name], name).toBe(text.replace(' /* a */,', ', /* a */'));
    }
    expect(readFiles(repo, files)).toEqual(files);
  });
});
