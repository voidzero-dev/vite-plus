import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { InlineConfig, Plugin } from 'vite';
import { build, createBuilder } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { scanHooks } from '../build-scan.ts';

const SECRET = 'a-secret-value-of-the-server';
const LEAK = `console.log('${SECRET}');`;

let root: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-scan-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function configWith(files: Record<string, string>, options: InlineConfig = {}): InlineConfig {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const { plugins, ...rest } = options;
  const config = { SESSION_SECRET: { value: SECRET, isSensitive: true } };
  const state = { varlockLastError: undefined, varlockLoadedEnv: { config } };
  const scan: Plugin = { name: 'scan', sharedDuringBuild: true, ...scanHooks(state) };
  return {
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [scan, ...(plugins ?? [])],
    ...rest,
  };
}

const PAGE = '<script type="module" src="/main.js"></script>';

describe('scanHooks', () => {
  it('fails for a secret in the client output, and does not show it', async () => {
    const config = configWith({ 'index.html': PAGE, 'main.js': `console.log(1);\n${LEAK}` });
    const failure = build(config);
    await expect(failure).rejects.toThrow(
      /SESSION_SECRET: dist\/assets\/index-[\w-]+\.js:\d+:\d+\nRead a secret in server code only\./,
    );
    await expect(failure).rejects.not.toThrow(SECRET);
  });

  it('passes for a client without the secret, and for a server with it', async () => {
    await build(configWith({ 'index.html': PAGE, 'main.js': 'console.log(1);' }));
    await build(configWith({ 'server.mjs': LEAK }, { build: { ssr: 'server.mjs' } }));
    expect(fs.readFileSync(path.join(root, 'dist/server.mjs'), 'utf8')).toContain(SECRET);
  });

  it('reads the files of `public/`', async () => {
    const files = { 'index.html': PAGE, 'main.js': '', 'public/config.json': `["${SECRET}"]` };
    await expect(build(configWith(files))).rejects.toThrow('SESSION_SECRET: dist/config.json:1:3');
  });

  it('reads a page that a plugin writes at the end', async () => {
    const render: Plugin = {
      name: 'render',
      closeBundle() {
        fs.writeFileSync(path.join(root, 'dist/about.html'), `<p>${SECRET}</p>`);
      },
    };
    const files = { 'index.html': PAGE, 'main.js': '' };
    await expect(build(configWith(files, { plugins: [render] }))).rejects.toThrow(
      'SESSION_SECRET: dist/about.html:1:4',
    );
  });

  it('does not read the server output in the client output', async () => {
    const files = { 'index.html': PAGE, 'main.js': '', 'server.js': LEAK };
    const builder = await createBuilder(
      configWith(files, {
        environments: {
          client: { build: { outDir: 'dist' } },
          ssr: { build: { outDir: 'dist/server', rolldownOptions: { input: 'server.js' } } },
        },
      }),
    );
    await builder.build(builder.environments.ssr);
    await expect(builder.build(builder.environments.client)).resolves.toBeDefined();
  });

  it('reads only the bundle when the output directory contains the project', async () => {
    const page = { 'app/index.html': PAGE, 'app/.env.local': `SESSION_SECRET=${SECRET}\n` };
    const options: InlineConfig = {
      root: path.join(root, 'app'),
      build: { outDir: '..', emptyOutDir: false },
    };
    await build(configWith({ ...page, 'app/main.js': 'console.log(1);' }, options));
    await expect(build(configWith({ ...page, 'app/main.js': LEAK }, options))).rejects.toThrow(
      'SESSION_SECRET: ../assets/index-',
    );
  });
});
