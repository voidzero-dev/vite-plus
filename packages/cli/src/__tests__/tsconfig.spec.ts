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

/**
 * Use a fixer that writes `output` in the first run. In the second run, it copies `repo` to
 * `input` and runs `second`.
 */
function useFixer(dir: string, output: Record<string, string>, second = 'process.exit(1);') {
  const fixerPath = path.join(dir, 'fixer.mjs');
  fs.writeFileSync(
    fixerPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const repo = ${JSON.stringify(path.join(dir, 'repo'))};
const input = ${JSON.stringify(path.join(dir, 'input'))};
if (fs.existsSync(input)) {
  fs.cpSync(repo, input, { recursive: true });
  ${second}
} else {
  fs.mkdirSync(input);
  for (const [name, text] of Object.entries(${JSON.stringify(output)})) {
    fs.writeFileSync(path.join(repo, name), text);
  }
}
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
      name: 'after baseUrl',
      text: '{ "compilerOptions": { "strict": true /* a */, "baseUrl": "." /* b, c */, "lib": [] /* d */ } /* e */ }',
      input:
        '{ "compilerOptions": { "strict": true /* a */, "baseUrl": ".", /* b, c */ "lib": [] /* d */ } /* e */ }',
    },
    {
      name: 'at the end of an object',
      text: '{ "compilerOptions": { "baseUrl": ".", "paths": { "a": ["b"] // a\n, }, "strict": true /* b */ , } /* c */, }',
      input:
        '{ "compilerOptions": { "baseUrl": ".", "paths": { "a": ["b"], // a\n }, "strict": true, /* b */  }, /* c */ }',
    },
    {
      name: 'after baseUrl at the end of the options',
      text: '{ "compilerOptions": { "strict": true, "baseUrl": "." /* a */, } }',
      input: '{ "compilerOptions": { "strict": true, "baseUrl": ".", /* a */ } }',
    },
    {
      name: 'of the only option',
      text: '{ "compilerOptions": { "baseUrl": "." } }',
      input: '{ "compilerOptions": { "baseUrl": ".", } }',
    },
    {
      name: 'before the last option',
      text: '{ "compilerOptions": { "strict": true /* a */, "baseUrl": "." /* b */ } }',
      input: '{ "compilerOptions": { "strict": true /* a */, "baseUrl": ".", /* b */ } }',
    },
  ])('runs the fixer again if it can miss the comma $name', async ({ text, input }) => {
    const dir = createTempDir();
    const repo = path.join(dir, 'repo');
    const files = { 'app/tsconfig.json': text, 'tsconfig.other.json': text };
    const output = { ...files, 'app/tsconfig.json': '{ "compilerOptions": {} }' };
    writeFiles(repo, { 'package.json': '{}', ...files });
    useFixer(
      dir,
      { 'app/tsconfig.json': '{,}', 'tsconfig.other.json': '{,}' },
      `fs.writeFileSync('tsconfig.json', ${JSON.stringify(output['app/tsconfig.json'])});`,
    );

    await expect(fixBaseUrlInTsconfig(path.join(repo, 'app'), { silent: true })).resolves.toBe(
      'fixed',
    );

    expect(readFiles(path.join(dir, 'input'), files)).toEqual({
      'app/tsconfig.json': input,
      'tsconfig.other.json': input,
    });
    expect(readFiles(repo, output)).toEqual({ ...output, 'tsconfig.other.json': input });
  });

  it.each([
    '{ "compilerOptions": { "strict": true /* a */, "baseUrl": ".", /* b */ "lib": [] /* c */ } }',
    '{ "compilerOptions": { "strict": true, /* a */ "baseUrl": "." /* b */ } }',
    '{ "compilerOptions": { "strict": true /* a */, "baseUrl": ".", } }',
    '{ "compilerOptions": { "baseUrl": ".", /* a */ "strict": true /* a */, } }',
    '{ "compilerOptions": { "baseUrl": ".", "strict": true /* a */, } }',
    '{ "compilerOptions": { "baseUrl": "." /* a */ } }',
  ])('runs the fixer once if its result is valid: %s', async (text) => {
    const dir = createTempDir();
    const output = { 'tsconfig.json': '{ "compilerOptions": { "strict": true /* a */ } }' };
    writeFiles(dir, {
      'repo/package.json': '{}',
      'repo/tsconfig.json': text,
      'repo/tsconfig.other.json': '{ "compilerOptions": { "lib": [] } }',
      // The fixer does not change these configs.
      'repo/tsconfig.unchanged.json': '{ "compilerOptions": { "lib": [] /* a */, } }',
      'repo/tsconfig.invalid.json': '{ "compilerOptions": { "lib": [] /* a */, } } }',
    });
    // Moving commas would not change the input of the other config.
    useFixer(dir, { ...output, 'tsconfig.other.json': '{,}' });

    await expect(fixBaseUrlInTsconfig(path.join(dir, 'repo'), { silent: true })).resolves.toBe(
      'fixed',
    );

    expect(readFiles(path.join(dir, 'repo'), output)).toEqual(output);
  });

  it('runs the fixer again if it adds an option inside a comment', async () => {
    const dir = createTempDir();
    const tsconfig = path.join(dir, 'repo/tsconfig.json');
    const files = {
      'tsconfig.json':
        '{ "compilerOptions": { /* a, b */ "baseUrl": ".", "lib": []\n/* a, b */, } }',
    };
    writeFiles(path.join(dir, 'repo'), files);
    useFixer(
      dir,
      {
        'tsconfig.json': '{ "compilerOptions": { /* a, b */ "lib": []\n/* a,"paths": {}, b */, } }',
      },
      `fs.writeFileSync('tsconfig.json', '{}');`,
    );

    await expect(fixBaseUrlInTsconfig(path.join(dir, 'repo'), { silent: true })).resolves.toBe(
      'fixed',
    );

    expect(readFiles(path.join(dir, 'input'), files)).toEqual({
      'tsconfig.json':
        '{ "compilerOptions": { /* a, b */ "baseUrl": ".", "lib": [],\n/* a, b */ } }',
    });
    expect(fs.readFileSync(tsconfig, 'utf8')).toBe('{}');
  });

  it('restores the config if the second run cannot start', async () => {
    const dir = createTempDir();
    const files = {
      'tsconfig.json': '{ "compilerOptions": { "baseUrl": "." /* a */, "lib": [] } }',
    };
    writeFiles(path.join(dir, 'repo'), files);
    const fixerPath = path.join(dir, 'fixer.mjs');
    fs.writeFileSync(
      fixerPath,
      `#!/usr/bin/env node
import fs from 'node:fs';

fs.writeFileSync('tsconfig.json', '{,}');
fs.rmSync(process.argv[1]);
`,
    );
    fs.chmodSync(fixerPath, 0o755);
    process.env.VP_CLI_BIN = fixerPath;

    await expect(fixBaseUrlInTsconfig(path.join(dir, 'repo'), { silent: true })).resolves.toBe(
      'failed',
    );

    expect(readFiles(path.join(dir, 'repo'), files)).toEqual(files);
  });

  it('restores all configs if the second run fails', async () => {
    const dir = createTempDir();
    const repo = path.join(dir, 'repo');
    const options = '"compilerOptions": { "lib": [] /* a */, }';
    const files = {
      'app/tsconfig.json': `{
        "extends": ["../base/tsconfig", "self/base/own", "#config", "..", "dep/tsconfig"],
        "references": [{ "path": "./lib/config.json" }, { "path": "..\\\\win" }],
        "compilerOptions": { "baseUrl": "." /* a */, "strict": true }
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
      'app/TSConfig.upper.json': '{ "compilerOptions": { "baseUrl": "." /* a */, "lib": [] } }',
      'tsconfig.json': `{ ${options} }`,
    };
    const withoutCommas = { 'app/tsconfig.valid.json': '{ "compilerOptions": { "lib": [] } }' };
    writeFiles(repo, {
      ...files,
      ...withoutCommas,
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
    const all = { ...files, ...withoutCommas };
    const unchanged = path.join(repo, 'app/tsconfig.unchanged.json');
    fs.writeFileSync(unchanged, '{}');
    fs.utimesSync(unchanged, 0, 0);
    useFixer(
      dir,
      Object.fromEntries(Object.keys(all).map((name) => [name, '{,}'])),
      `fs.writeFileSync(repo + '/app/tsconfig.json', '{'); process.exit(1);`,
    );

    await expect(fixBaseUrlInTsconfig(path.join(repo, 'app'), { silent: true })).resolves.toBe(
      'failed',
    );

    const input = readFiles(path.join(dir, 'input'), all);
    for (const [name, text] of Object.entries(files)) {
      expect(input[name], name).toBe(text.replace(' /* a */,', ', /* a */'));
    }
    expect(readFiles(path.join(dir, 'input'), withoutCommas)).toEqual(withoutCommas);
    expect(readFiles(repo, all)).toEqual(all);
    expect(fs.statSync(unchanged).mtimeMs).toBe(0);
  });
});
