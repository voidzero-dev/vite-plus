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

/** Use a fixer that writes `output` to `repo`, and then runs `script`. */
function useFixer(dir: string, output: Record<string, string>, script = '') {
  const fixerPath = path.join(dir, 'fixer.mjs');
  fs.writeFileSync(
    fixerPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const repo = ${JSON.stringify(path.join(dir, 'repo'))};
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

  it.each([
    {
      name: 'after another option',
      input: String.raw`{ "compilerOptions": { "outDir": "a\",,", /* b, */ "baseUrl": ".", // c,,
        "lib": [",", ","] } }`,
      output: String.raw`{ "compilerOptions": { "outDir": "a\",,", /* b, */ , // c,,
        "lib": [",", ","] } }`,
      expected: String.raw`{ "compilerOptions": { "outDir": "a\",,", /* b, */  // c,,
        "lib": [",", ","] } }`,
    },
    {
      name: 'before the first option',
      input: '\uFEFF{ "compilerOptions": { "baseUrl": "." /* a */, } }',
      output: '\uFEFF{ "compilerOptions": { /* a */, "paths": {}, } }',
      expected: '\uFEFF{ "compilerOptions": { /* a */ "paths": {}, } }',
    },
  ])('removes the extra comma that the fixer leaves $name', async ({ input, output, expected }) => {
    const dir = createTempDir();
    const files = { 'tsconfig.json': input };
    writeFiles(path.join(dir, 'repo'), files);
    useFixer(dir, { 'tsconfig.json': output });

    await expect(fixBaseUrlInTsconfig(path.join(dir, 'repo'), { silent: true })).resolves.toBe(
      'fixed',
    );

    expect(readFiles(path.join(dir, 'repo'), files)).toEqual({ 'tsconfig.json': expected });
  });

  it('leaves a config invalid if the fixer wrote an option into a comment', async () => {
    const dir = createTempDir();
    const files = {
      'tsconfig.json':
        '{ "extends": "./base.json", "compilerOptions": { "baseUrl": "./src" /* a */, "lib": []\n/* b, c */, } }',
    };
    const output = {
      'tsconfig.json':
        '{ "extends": "./base.json", "compilerOptions": {, "lib": []\n/* b, "paths": {}, c */, } }',
    };
    writeFiles(path.join(dir, 'repo'), files);
    useFixer(dir, output);

    await fixBaseUrlInTsconfig(path.join(dir, 'repo'), { silent: true });

    expect(readFiles(path.join(dir, 'repo'), files)).toEqual(output);
  });

  it.each<{ status: string; output: Record<string, string>; script: string }>([
    { status: 'fixed', output: { 'tsconfig.json': '{}' }, script: '' },
    { status: 'failed', output: {}, script: 'process.exit(1);' },
  ])(
    'keeps edits that are saved while the fixer runs: $status',
    async ({ status, output, script }) => {
      const dir = createTempDir();
      const repo = path.join(dir, 'repo');
      const other = {
        'packages/a/tsconfig.json': '{ "compilerOptions": { "strict": false /* a */, } }',
        // An invalid config is not changed.
        'packages/b/tsconfig.json': '{ "compilerOptions": { , "strict": false } }',
      };
      const files = {
        'package.json': '{}',
        'tsconfig.json': '{ "compilerOptions": { "baseUrl": "." } }',
        'tsconfig.deleted.json': '{}',
        'packages/c/tsconfig.json': '{ "compilerOptions": { "strict": false } }',
        'packages/d/tsconfig.json': '{ "compilerOptions": { "strict": false } }',
      };
      const edits = {
        'packages/c/tsconfig.json': '{ "compilerOptions": { "strict": true } }',
        'packages/d/tsconfig.json': '{ "compilerOptions": { "strict": true, "lib": ',
      };
      writeFiles(repo, { ...files, ...other });
      useFixer(
        dir,
        { ...output, ...edits },
        `fs.rmSync(path.join(repo, 'tsconfig.deleted.json')); ${script}`,
      );

      await expect(fixBaseUrlInTsconfig(repo, { silent: true })).resolves.toBe(status);

      expect(readFiles(repo, { ...other, ...edits })).toEqual({ ...other, ...edits });
    },
  );

  it('repairs all configs that the fixer can change', async () => {
    const dir = createTempDir();
    const repo = path.join(dir, 'repo');
    const options = '"compilerOptions": { "lib": [] }';
    const files = {
      'app/tsconfig.json': `{
        "extends": ["../base/tsconfig", "self/base/own", "#config", "..", "dep/tsconfig"],
        "references": [{ "path": "./lib/config.json" }, { "path": "..\\\\win" }],
        "compilerOptions": { "baseUrl": "." }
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
      'app/TSConfig.upper.json': '{ "compilerOptions": { "baseUrl": "." } }',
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
    const broken = Object.entries(files).map(([name, text]) => [
      name,
      text.replace('"compilerOptions": {', '$& ,'),
    ]);
    useFixer(dir, Object.fromEntries(broken), 'process.exit(1);');

    await expect(fixBaseUrlInTsconfig(path.join(repo, 'app'), { silent: true })).resolves.toBe(
      'failed',
    );

    const expected = Object.entries(files).map(([name, text]) => [
      name,
      text.replace('"compilerOptions": {', '$& '),
    ]);
    expect(readFiles(repo, files)).toEqual(Object.fromEntries(expected));
  });
});
