import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findEnvFiles } from '../env-files.ts';
import {
  appDirectory,
  clientPrefixes,
  hasAdaptedSchema,
  layoutProblem,
  otherFramework,
  ownerOf,
  readOtherProjects,
  readProject,
  typesFilesFor,
} from '../project.ts';
import { EXAMPLE_ITEM } from '../varlock-draft.ts';
import { unloadedSchema } from '../vite-config.ts';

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

/** Write the Vite config of the directory `name`. */
function writeConfig(name: string, config: string): string {
  const directory = path.join(dir, name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'vite.config.ts'),
    `import { defineConfig } from 'vite-plus';\nexport default defineConfig(${config});\n`,
  );
  return directory;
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

  it('takes a directory with an app of its own for the project, next to others in a package', () => {
    writePackageJson({ name: 'shop' });
    const client = writeConfig('client', "{ envPrefix: 'APP_' }");
    expect(readProject(client).directory).toBe(dir);
    fs.writeFileSync(path.join(client, '.env'), 'APP_TITLE=Shop\n');
    expect(readProject(client)).toMatchObject({
      directory: client,
      packageJson: { name: 'shop' },
      config: { envPrefixes: ['APP_'] },
    });
    // The Vite commands look in another directory, which `init` names.
    fs.writeFileSync(path.join(client, 'index.html'), '');
    writeConfig('client', "{ envDir: '..' }");
    expect(layoutProblem(client, readProject(client), findEnvFiles(client))).toMatch(
      /^vite\.config\.ts reads its env files from \.\., so .* Run `vp dotenv init` in that directory\.$/,
    );
  });

  it('takes a directory with one more config of a package for a part of that', () => {
    writePackageJson({ name: 'shop' });
    const client = writeConfig('client', "{ envPrefix: 'APP_' }");
    fs.writeFileSync(path.join(client, '.env'), 'APP_TITLE=Shop\n');
    writeConfig('.', "{ envDir: 'client' }");
    expect(readProject(client).directory).toBe(dir);
    writeConfig('.', '{}');
    // `vp dev --config client/vite.config.ts` has its root here.
    fs.writeFileSync(path.join(dir, 'index.html'), '');
    expect(readProject(client).directory).toBe(dir);
    fs.writeFileSync(path.join(client, 'index.html'), '');
    writeConfig('.', "{ envDir: 'client' }");
    expect(readProject(client).directory).toBe(client);
    expect(readOtherProjects(client, [dir, client]).apps).toMatchObject([{ directory: dir }]);
  });

  it('finds a relative `root` from the package, for a command that starts there', () => {
    writePackageJson({ name: 'shop' });
    const client = writeConfig('client', "{ root: 'client', envPrefix: 'APP_' }");
    fs.writeFileSync(path.join(client, 'index.html'), '');
    fs.writeFileSync(path.join(client, '.env'), 'APP_TITLE=Shop\n');
    const project = readProject(client);
    expect(project).toMatchObject({ directory: client, config: { envPrefixes: ['APP_'] } });
    expect(layoutProblem(client, project, findEnvFiles(client))).toBeUndefined();
    expect(unloadedSchema(client, project.config)).toBeUndefined();
  });

  it('finds the page of an app in its Vite root', () => {
    writePackageJson({ name: 'shop' });
    const client = writeConfig('client', "{ root: 'src', envDir: '..', envPrefix: 'APP_' }");
    fs.mkdirSync(path.join(client, 'src'));
    fs.writeFileSync(path.join(client, 'src/index.html'), '');
    fs.writeFileSync(path.join(dir, 'index.html'), '');
    const project = readProject(client);
    expect(project.directory).toBe(client);
    expect(clientPrefixes(project, ['APP_TITLE'])).toEqual(['APP_']);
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
  return layoutProblem(
    directory,
    readProject(directory, hasAdaptedSchema),
    findEnvFiles(directory),
  );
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

/** The problem of `init` in the root of an app with the `envDir` `env`. */
function inRoot(action: string): string {
  return `vite.config.ts reads its env files from env, so the Vite commands look for .env.schema there. ${action}, then run \`vp dotenv init\` in that directory.`;
}

/** The problem of `init` in the `envDir`, when the root has a draft. */
function inEnvDir(action: string): string {
  return `../.env.schema is a draft of \`varlock init\`, and the Vite commands load it in place of a schema here. ${action}, then run \`vp dotenv init\` again.`;
}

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

  it('does not take a draft of `varlock init` in the root for the place of the schema', () => {
    const config = "{ envDir: 'env' }";
    fs.writeFileSync(path.join(dir, '.env.schema'), EXAMPLE_ITEM);
    expect(problemIn('.', config)).toBe(inRoot('Move the draft of `varlock init` there'));
    expect(problemIn('env', config, ['.env'])).toBe(inEnvDir('Move it here'));
    fs.writeFileSync(path.join(dir, 'env/.env.schema'), EXAMPLE_ITEM);
    expect(problemIn('.', config)).toBe(inRoot('Delete the draft of `varlock init` here'));
    expect(problemIn('env', config)).toBe(inEnvDir('Delete it'));
    // The Vite commands load an adapted schema in the root.
    fs.writeFileSync(path.join(dir, '.env.schema'), 'PORT=3000\n');
    expect(problemIn('.', config)).toBeUndefined();
  });

  it('names a directory with the name of an env file', () => {
    fs.mkdirSync(path.join(dir, '.env.d'));
    expect(problemIn('.', '{}')).toMatch(/^\.env\.d is a directory/);
  });
});

/** Write an app in `name`, a directory of the workspace. */
function writeApp(name: string, config: string): string {
  const directory = writeConfig(name, config);
  fs.writeFileSync(path.join(directory, 'package.json'), '{}');
  return directory;
}

describe('readOtherProjects', () => {
  it('finds the apps whose `envDir` is the directory', () => {
    writePackageJson({ name: 'root' });
    const env = path.join(dir, 'env');
    fs.mkdirSync(env);
    const web = writeApp('apps/web', "{ envDir: '../../env' }");
    const admin = writeApp('apps/admin', "{ root: 'src', envDir: '../../../env' }");
    const root = writeApp('apps/root', "{ envDir: '../..' }");
    const own = writeApp('apps/own', '{}');
    const dynamic = writeApp('apps/dynamic', '{ envDir: directory }');
    const directories = [dir, web, admin, root, own, dynamic, path.join(dir, 'packages/none')];
    const find = (cwd: string) => {
      const { apps, unknown } = readOtherProjects(cwd, directories, hasAdaptedSchema);
      return { apps: apps.map(({ directory }) => directory), unknown };
    };
    const unknown = [path.join(dynamic, 'vite.config.ts')];
    expect(find(env)).toEqual({ apps: [web, admin], unknown });
    expect(find(dir)).toEqual({ apps: [root], unknown });
    expect(find(own)).toEqual({ apps: [], unknown });
    // The schema in the root of an app wins, but not a draft.
    fs.writeFileSync(path.join(web, '.env.schema'), EXAMPLE_ITEM);
    expect(find(env).apps).toEqual([web, admin]);
    const { apps } = readOtherProjects(env, directories, hasAdaptedSchema);
    expect(layoutProblem(env, readProject(env), findEnvFiles(env), apps)).toMatch(
      /^\.\.\/apps\/web\/\.env\.schema is a draft of `varlock init`.* Move it here, then/,
    );
    fs.writeFileSync(path.join(web, '.env.schema'), 'PORT=3000\n');
    expect(find(env).apps).toEqual([admin]);
  });

  it('names the configs with an `envDir` that it cannot read, and no other ones', () => {
    writePackageJson({ name: 'root' });
    const returns = `(({ command }) => {
  if (command === 'serve') {
    return { envDir: '../..' };
  }
  return { envDir: '../..', base: '/app/' };
})`;
    const names = Object.entries({
      'apps/spread': "{ ...base, envDir: '../..' }",
      'apps/returns': returns,
      'apps/root': "{ root: demo, envDir: '../../..' }",
      // Without an `envDir`, the env files are those of the root of the app.
      'packages/demo': '{ root: demo }',
      'packages/base': '{ ...base }',
    }).map(([name, config]) => writeApp(name, config));
    expect(readOtherProjects(dir, names)).toEqual({
      apps: [],
      unknown: names.slice(0, 3).map((name) => path.join(name, 'vite.config.ts')),
    });
  });

  it.each([
    "defineConfig(mergeConfig(base, { envDir: '../..' }))",
    "mergeConfig(base, { envDir: '../..' })",
    "defineApp({ envDir: '../..' })",
    'defineConfig(config)',
    'defineConfig({ ...config, base })',
  ])('names the config `%s`', (config) => {
    writePackageJson({ name: 'root' });
    const web = writeApp('apps/web', '{}');
    const file = path.join(web, 'vite.config.ts');
    fs.writeFileSync(
      file,
      `import { defineConfig, mergeConfig } from 'vite-plus';\nimport { base, defineApp } from '../../base.ts';\nconst config = { envDir: '../..' };\nexport default ${config};\n`,
    );
    expect(readOtherProjects(dir, [web])).toEqual({ apps: [], unknown: [file] });
  });

  it('is no reason for a schema in the root of an app with another `envDir`', () => {
    writePackageJson({ name: 'root' });
    const web = writeApp('apps/web', "{ envDir: '../..' }");
    const problem = (config: string) => {
      fs.writeFileSync(
        path.join(dir, 'vite.config.ts'),
        `import { defineConfig } from 'vite-plus';\nexport default defineConfig(${config});\n`,
      );
      const { apps } = readOtherProjects(dir, [web]);
      expect(apps).toHaveLength(1);
      return layoutProblem(dir, readProject(dir), findEnvFiles(dir), apps);
    };
    expect(problem("{ envDir: 'env' }")).toMatch(/^vite\.config\.ts reads its env files from env,/);
    expect(problem('{}')).toBeUndefined();
    // The Vite commands of this config never load a schema here.
    expect(problem("{ root: 'site' }")).toBeUndefined();
  });

  it('accepts the `envDir` of an app, also without env files', () => {
    writePackageJson({ name: 'root' });
    const env = path.join(dir, 'env');
    fs.mkdirSync(env);
    const web = writeApp('apps/web', "{ envDir: '../../env' }");
    const { apps } = readOtherProjects(env, [web]);
    expect(layoutProblem(env, readProject(env), findEnvFiles(env))).toMatch(/^env has no package/);
    expect(layoutProblem(env, readProject(env), findEnvFiles(env), apps)).toBeUndefined();
  });
});

/** The files that each project with the env files of the directory `cwd` reads. */
function filesOf(
  typesFiles: Array<string>,
  directories: Array<string>,
  { cwd = '', onlyAppsHaveVarlock = false } = {},
) {
  const context = {
    cwd: path.join(dir, cwd),
    apps: directories.map((directory) => readProject(path.join(dir, directory))),
    onlyAppsHaveVarlock,
  };
  // An app can be in a directory below its `package.json`.
  for (const [index, app] of context.apps.entries()) {
    app.directory = path.join(dir, directories[index]);
  }
  return ['', ...directories].map((directory) =>
    typesFilesFor(context, typesFiles, path.join(dir, directory)),
  );
}

/** Make packages, which have varlock when `hasVarlock` is true. */
function writePackages(directories: Array<string>, hasVarlock = false) {
  for (const directory of directories) {
    const target = path.join(dir, directory, 'node_modules/varlock');
    fs.mkdirSync(hasVarlock ? target : path.join(dir, directory), { recursive: true });
    fs.writeFileSync(path.join(dir, directory, 'package.json'), '{}');
    if (hasVarlock) {
      fs.writeFileSync(path.join(target, 'package.json'), '{}');
    }
  }
}

describe('typesFilesFor', () => {
  it('gives a file of one app to no other app that has its own', () => {
    writePackages(['', 'apps/web', 'apps/admin']);
    const [web, admin] = ['apps/web/src/env.ts', 'apps/admin/src/env.ts'];
    const apps = ['apps/web', 'apps/admin'];
    expect(filesOf([web, admin], apps)).toEqual([[web, admin], [web], [admin]]);
    // One without its own reads the one that there is.
    expect(filesOf([web], apps)).toEqual([[web], [web], [web]]);
    // The package of the env files can have one for all.
    expect(filesOf(['env.d.ts', admin], apps)).toEqual([
      ['env.d.ts'],
      ['env.d.ts'],
      ['env.d.ts', admin],
    ]);
  });

  it('knows a file for all in a package that only has the env files', () => {
    writePackages(['', 'packages/env', 'apps/site']);
    const options = { cwd: 'packages/env' };
    const site = '../../apps/site/env.d.ts';
    expect(filesOf(['env.d.ts', site], ['', 'apps/site'], options)).toEqual([
      ['env.d.ts'],
      ['env.d.ts'],
      ['env.d.ts', site],
    ]);
    const context = { cwd: path.join(dir, 'packages/env'), apps: [readProject(dir)] };
    expect(ownerOf(context, 'src/env.d.ts')).toBeUndefined();
    expect(ownerOf(context, '../../src/env.d.ts')).toBeUndefined();
    // Another package is no app any more, such as one that got its own schema.
    expect(ownerOf(context, site)).toBe(path.join(dir, 'apps/site'));
  });

  it('gives a file to no app from where TypeScript does not find varlock', () => {
    writePackages(['client', 'server', 'shop'], true);
    const options = { onlyAppsHaveVarlock: true };
    const files = ['env.d.ts', 'client/env.d.ts', 'shop/env.d.ts'];
    expect(filesOf(files, ['client', 'server', 'shop/web'], options)).toEqual([
      [],
      ['client/env.d.ts'],
      [],
      // The package of the app has it.
      ['shop/env.d.ts'],
    ]);
  });

  it('gives a file to no app that has another copy of varlock', () => {
    writePackages(['', 'client'], true);
    writePackages(['client/admin', 'server']);
    expect(filesOf(['env.d.ts'], ['client', 'server'])).toEqual([['env.d.ts'], [], ['env.d.ts']]);
    const files = ['env.d.ts', 'client/env.d.ts'];
    expect(filesOf(files, ['client', 'client/admin', 'server'])).toEqual([
      ['env.d.ts'],
      ['client/env.d.ts'],
      ['client/env.d.ts'],
      ['env.d.ts'],
    ]);
  });
});
