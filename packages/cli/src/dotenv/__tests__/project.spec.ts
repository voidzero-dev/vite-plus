import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findEnvFiles } from '../env-files.ts';
import {
  appDirectory,
  clientPrefixes,
  layoutProblem,
  otherFramework,
  readProject,
} from '../project.ts';
import { EXAMPLE_ITEM } from '../varlock-draft.ts';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-project-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writePackageJson(packageJson: object) {
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(packageJson));
}

describe('readProject', () => {
  it('finds the package and the Vite config above the working directory', () => {
    writePackageJson({ name: 'app' });
    fs.writeFileSync(path.join(dir, 'vite.config.ts'), 'export default {};\n');
    fs.mkdirSync(path.join(dir, 'env'));
    const project = readProject(path.join(dir, 'env'));
    expect(project.directory).toBe(dir);
    expect(project.packageJson).toEqual({ name: 'app' });
    expect(project.config?.file).toBe(path.join(dir, 'vite.config.ts'));
  });

  it('reads a package.json with errors as an empty one', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), '{');
    expect(readProject(dir)).toEqual({ directory: dir, packageJson: {}, config: undefined });
  });
});

function isClientApp(packageJson: object, variables: Array<string> = []): boolean {
  writePackageJson(packageJson);
  return clientPrefixes(readProject(dir), variables).length > 0;
}

describe('clientPrefixes', () => {
  it('finds a client app in the Vite commands', () => {
    for (const command of [
      'vp dev',
      'vp build && vp preview',
      // The migration writes these in a workspace root.
      'vp -C . dev',
      'tsc && vp -C . build',
      'vite build',
      'vite',
      'vite --port 3000',
      'concurrently "vite" "node server.js"',
      "concurrently 'vp dev' 'node server.js'",
    ]) {
      expect(isClientApp({ scripts: { script: command } }), command).toBe(true);
    }
  });

  it('finds a client app in the packages, the variables, or an index.html', () => {
    expect(isClientApp({ dependencies: { 'react-dom': '^19.0.0' } })).toBe(true);
    expect(isClientApp({ devDependencies: { astro: '^6.0.0' } })).toBe(true);
    expect(isClientApp({}, ['DATABASE_URL', 'VITE_API_URL'])).toBe(true);
    fs.writeFileSync(path.join(dir, 'index.html'), '');
    expect(isClientApp({})).toBe(true);
  });

  it('tells a server or a library from a client app', () => {
    const scripts = { dev: 'egg-bin dev', test: 'egg-bin test', lint: 'vp lint', fmt: 'vp fmt' };
    expect(isClientApp({ scripts, dependencies: { egg: '^4.0.0' } }, ['PORT'])).toBe(false);
    for (const command of [
      'vp test',
      'vitest run',
      'vp run build',
      'vp -C apps/web build',
      'vp -C .. build',
      'vp -C . run build',
      'vitepress dev',
      'vite-node a.ts',
    ]) {
      expect(isClientApp({ scripts: { script: command } }), command).toBe(false);
    }
    expect(isClientApp({ scripts: [], dependencies: 'none' })).toBe(false);
    // Astro and SvelteKit use this prefix. Without them, it can be any name.
    const express = { dependencies: { express: '^5.0.0' } };
    expect(isClientApp(express, ['PUBLIC_URL', 'PUBLIC_KEY'])).toBe(false);
    expect(isClientApp(express, ['NEXT_PUBLIC_URL'])).toBe(true);
  });

  it('has the prefix of the framework, those of the Vite config, or the one of Vite', () => {
    const prefixes = (packages: object) => {
      writePackageJson({ scripts: { dev: 'vp dev' }, dependencies: packages });
      return clientPrefixes(readProject(dir), []);
    };
    expect(prefixes({ vue: '^3.0.0' })).toEqual(['VITE_']);
    const config = "export default { envPrefix: ['REACT_APP_', 'APP_'] };\n";
    fs.writeFileSync(path.join(dir, 'vite.config.ts'), config);
    expect(prefixes({ vue: '^3.0.0' })).toEqual(['REACT_APP_', 'APP_']);
    // Nuxt does not read the Vite config.
    expect(prefixes({ nuxt: '^4.0.0' })).toEqual(['NUXT_PUBLIC_']);
    expect(prefixes({ next: '^16.0.0' })).toEqual(['NEXT_PUBLIC_']);
    expect(prefixes({ astro: '^6.0.0' })).toEqual(['PUBLIC_']);
  });
});

describe('otherFramework', () => {
  it('finds a framework that does not read the Vite config', () => {
    writePackageJson({ dependencies: { next: '^16.0.0' } });
    expect(otherFramework(readProject(dir))).toEqual({
      name: 'Next.js',
      command: 'next dev',
      integration: '@varlock/nextjs-integration',
      publicPrefix: 'NEXT_PUBLIC_',
    });
    writePackageJson({ dependencies: { react: '^19.0.0' }, devDependencies: { astro: '^6.0.0' } });
    expect(otherFramework(readProject(dir))?.name).toBe('Astro');
    writePackageJson({ dependencies: { '@sveltejs/kit': '^2.0.0' } });
    expect(otherFramework(readProject(dir))).toBeUndefined();
  });
});

/** The problem of `init` in the directory `cwd` of the package, which has `files`. */
function problemIn(cwd: string, config: string, files: Array<string> = []): string | undefined {
  writePackageJson({ name: 'app' });
  fs.writeFileSync(
    path.join(dir, 'vite.config.ts'),
    `import { defineConfig } from 'vite-plus';\nexport default defineConfig(${config});\n`,
  );
  const directory = path.join(dir, cwd);
  fs.mkdirSync(directory, { recursive: true });
  for (const file of files) {
    fs.writeFileSync(path.join(directory, file), 'PORT=3000\n');
  }
  return layoutProblem(directory, readProject(directory), findEnvFiles(directory));
}

describe('appDirectory', () => {
  it.each([
    ['the package for its `envDir`', 'env', "{ envDir: 'env' }", '.'],
    ['the package for the `root` of its config', 'app', "{ root: '.', envDir: 'app' }", '.'],
    ['another directory with env files', 'server', "{ envDir: 'env' }", 'server'],
    ['the package itself', '.', '{}', '.'],
  ])('is %s', (_, cwd, config, expected) => {
    expect(problemIn(cwd, config, ['.env'])).toBeUndefined();
    const directory = path.join(dir, cwd);
    expect(appDirectory(directory, readProject(directory))).toBe(path.join(dir, expected));
    // An `init` that did not end leaves its draft.
    fs.writeFileSync(path.join(directory, '.env.schema'), EXAMPLE_ITEM);
    expect(appDirectory(directory, readProject(directory))).toBe(path.join(dir, expected));
  });
});

describe('layoutProblem', () => {
  it('accepts the package, and a directory with env files', () => {
    expect(problemIn('.', '{}')).toBeUndefined();
    expect(problemIn('server', '{}', ['.env'])).toBeUndefined();
    expect(problemIn('api', '{}', ['.env.example'])).toBeUndefined();
  });

  it('sends the user from another directory to the package', () => {
    expect(problemIn('src', '{}')).toBe(
      `src has no package.json and no env files. Run \`vp dotenv init\` in ${dir}.`,
    );
  });

  it.each([
    ['env', "{ envDir: 'env' }"],
    ['app', "{ root: 'app' }"],
  ])('sends the user to %s, the directory of the config, and accepts it there', (name, config) => {
    expect(problemIn('.', config)).toBe(
      `vite.config.ts reads its env files from ${name}, so the Vite commands look for .env.schema there. Run \`vp dotenv init\` in that directory.`,
    );
    expect(problemIn(name, config)).toBeUndefined();
    expect(problemIn('src', config)).toMatch(/^src has no package\.json/);
    // A draft of `varlock init` there changes nothing.
    fs.writeFileSync(path.join(dir, name, '.env.schema'), EXAMPLE_ITEM);
    expect(problemIn(name, config)).toBeUndefined();
  });

  it('names a directory with the name of an env file', () => {
    fs.mkdirSync(path.join(dir, '.env.d'));
    expect(problemIn('.', '{}')).toMatch(/^\.env\.d is a directory/);
  });
});
