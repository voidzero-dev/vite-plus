# Creating a Project

`vp create` interactively scaffolds new Vite+ projects, monorepos, and apps inside existing workspaces.

## Overview

The `create` command is the fastest way to start with Vite+. It can be used in a few different ways:

- Start a new Vite+ monorepo
- Create a new standalone application or library
- Add a new app or library inside an existing project

This command supports built-in templates, community templates, and remote templates from GitHub and GitLab.

## Usage

```bash
vp create
vp create <template>
vp create <template> -- <template-options>
```

Outside an existing monorepo, enter `.` at the package name prompt to create the project in the current directory. Pressing Enter without typing creates a subdirectory with the suggested name.

For built-in and bundled `@org` templates, entering `.` works like passing `--directory .`. The CLI uses the folder name if it is a valid npm package name. Otherwise, it generates a name.

### Without the Global CLI

If you haven't installed [the global `vp`](/guide/global-cli) yet. Vite+ provides `create-vite-plus` package running `vp create` through your package manager.

::: code-group

```bash [pnpm]
pnpm create vite-plus
```

```bash [npm]
npm create vite-plus@latest
```

```bash [Yarn]
yarn create vite-plus
```

```bash [Bun]
bun create vite-plus
```

:::

The package manager that ran the command also runs the template and installs the new project. `--package-manager`, an existing workspace, or the template can select another one. See [Package manager selection](#package-manager-selection).

Arguments are forwarded to `vp create` unchanged, so the first argument is the template, not the target directory:

```bash
pnpm create vite-plus vite:application --directory my-app
```

If you are using npm, there is a `--` needed before options meant for `vp create`, for example `npm create vite-plus@latest -- vite:application --directory my-app`.

After creating the project, run `vp` through your package manager, for example `pnpm exec vp run`.

## Built-in Templates

Vite+ ships with these built-in templates:

- `vite:monorepo` creates a new monorepo
- `vite:application` creates a new application with `create-vite`, which offers templates for frameworks such as React, Vue, and Svelte
- `vite:library` creates a new TypeScript package that builds with [`vp pack`](/guide/pack). It does not set up a UI framework.
- `vite:generator` creates a new code generator (monorepo only, see [Code Generators](#code-generators))

## Template Sources

`vp create` is not limited to the built-in templates.

- Use shorthand templates like `vite`, `@tanstack/start`, `svelte`, `next-app`, `nuxt`, `react-router`, and `vue`
- Use full package names like `create-vite` or `create-next-app`
- Use local monorepo templates declared in [`create.templates`](#code-generators) (for example an internal component or service generator)
- Use remote templates from GitHub (`github:user/repo`) or GitLab (`gitlab:group/repo`)

GitLab templates must come from public repositories on `gitlab.com`.

Run `vp create --list` to see the built-in templates and the common shorthand templates Vite+ recognizes.

After a third-party template runs, `vp create` migrates the generated project to Vite+. When a standalone project already depends on `vite-plus`, `vp create` skips this migration and keeps the template's tooling choices.

Templates and generators can check [`VP_USER_AGENT`](/guide/global-cli#vp-user-agent) to avoid duplicate setup prompts. This check returns `false` for a direct `vp dlx` call and for older versions without the command field.

```js
const fromCreate = process.env.VP_USER_AGENT?.split(' ').includes('command/create') ?? false;
```

::: tip Svelte without SvelteKit
The `svelte` shorthand runs `sv create`, which creates a SvelteKit project. For Svelte without SvelteKit, run `vp create vite -- --template svelte-ts`.
:::

::: tip When no template fits
If no suitable template is available through `vp create`, use your framework or tool's own initializer to create the project. Then follow the [`vp migrate` guide](/guide/migrate) to move the generated project onto Vite+.
:::

### Node.js version for npm templates

A template from npm can declare the Node.js versions that it supports in `engines.node` of its `package.json`. If your global default from `vp env default` is outside that range, `vp create` runs the template on a version inside it. It prefers an installed version, then the newest LTS, and downloads a missing version. Your global default stays the same. If you set no default, the same applies to the latest LTS. If no such version is available, the template runs on your default. For a template without a version, npm can then select an older release that supports it. `vp create` reads the range for a template without a version, with a tag, or with an exact version, but not for a version range such as `void@1`. If your package manager runs an older release, for example because of a minimum release age, `vp create` uses the range of that release.

After the template finishes, the version comes from the new project. If its files declare none, the summary suggests a [`vp env pin`](/guide/env#manage) command, because `vp` commands in the project would use your global default. After `vp env off npm`, and without a system npm, a template can declare an npm version that only the npm of your global default matches. `vp create` then uses your global default to install and format the project, and suggests no pin.

`vp create` runs the template on your version if you select one with `vp env use` or `VP_NODE_VERSION`, or if the current directory declares one. With the default [`system`](/guide/env#system-node-js-as-the-default), it runs the template on the Node.js of your system. In an existing monorepo, it runs the template on the version of that monorepo.

## Package Manager Selection

`vp create` selects a package manager to run the template, and then one to install the new project.

To run the template, it uses the first of:

1. The `VP_PACKAGE_MANAGER` environment variable
2. The package manager of the existing monorepo
3. `--package-manager`
4. The package manager that the project in the current directory uses
5. The package manager that ran the command, such as npm for `npm create vite-plus@latest`
6. Your answer to the prompt. A run without prompts uses pnpm, or npm if pnpm is not available.

To set up and install a project outside an existing monorepo, it uses the first of:

1. The `VP_PACKAGE_MANAGER` environment variable
2. The `packageManager` or `devEngines.packageManager` field in the `package.json` of the template. This field also takes priority over `--package-manager` and over the package manager that ran the command.
3. The lockfile of the template, if the run has no prompts and only the default selected a package manager. A settings file such as `pnpm-workspace.yaml` does not select one.
4. The package manager that ran the template

Without the global `vp`, Vite+ does not download package managers. The package manager that the template selects must then be on your `PATH`, or `vp create` stops with an error.

## Options

- `--directory <dir>` writes the generated project into a specific target directory. Only built-in templates and bundled `@org` templates support this option. With `--transition`, it names the existing package to update, relative to the current directory.
- `--keep-existing` scaffolds into a directory that already has files without replacing any of them. See [Existing directories](#existing-directories).
- `--agent <name>` creates agent instructions files during scaffolding. Use `agents` for `AGENTS.md`, or `claude`, `gemini`, `copilot`, `cursor`, or `jetbrains`. Separate multiple names with commas.
- `--no-agent` skips agent instruction setup
- `--editor <name>` writes editor config files for `vscode`, `zed`, or `jetbrains`
- `--no-editor` skips editor config setup
- `--git` initializes a git repository
- `--no-git` skips git repository initialization
- `--package-manager <name>` uses a specified package manager (`pnpm`, `npm`, `yarn`, or `bun`). Outside an existing monorepo, a package manager that the template declares installs the project. See [Package manager selection](#package-manager-selection).
- `--approve-builds` approves and runs gated dependency build scripts without prompting
- `--no-interactive` runs without prompts
- `--verbose` shows detailed scaffolding output
- `--list` prints the available built-in and popular templates
- `--hooks` enables pre-commit hook setup (dispatcher + `.vite-hooks` + `staged` config)
- `--no-hooks` skips hook setup
- `--transition` re-applies a Bingo generator from the workspace or from `node_modules` to an existing project. See [Re-apply a generator](#re-apply-a-generator).
- `--allow-dirty` lets `--transition` run with uncommitted changes

::: info
`--git` and `--no-git` are not available when adding a package to an existing monorepo.
:::

A new project below the root of an existing Git repository, such as a package in a monorepo, leaves the Git hooks of that repository unchanged. `vp create` skips hook setup there and changes a `"prepare": "vp config"` script from the template to `vp config --no-hooks`, also in the workspace packages of a monorepo template. At the repository root, `--no-hooks` makes the same change when the repository has active hooks. Set up hooks at the repository root, or pass `--git` without `--keep-existing` to give a standalone project its own repository.

After create, manage the dispatcher with `vp hooks status`, `vp hooks disable`, and `vp hooks enable`. See the [Commit Hooks](/guide/commit-hooks).

### Dependency build scripts

For security, pnpm, bun, yarn (Berry), and npm (v12+) do not run a dependency's build scripts (`install` / `postinstall`, e.g. native builds like `better-sqlite3`) until you approve them. When a template adds such a dependency directly, `vp create` surfaces it after installing instead of leaving the project in a half-built state:

- Interactive: you are asked which of those dependencies to approve and build (nothing is selected by default).
- Non-interactive: a note lists them and points at `vp pm approve-builds`.
- `--approve-builds`: approves and builds them automatically, so non-interactive runs (CI) can produce a ready-to-use project. With pnpm 10, run `vp pm approve-builds` to choose builds manually, since automatic per-package approval requires pnpm 11 or later.

Approval is recorded the way each package manager expects: pnpm's `allowBuilds`, bun's `trustedDependencies`, npm's `allowScripts`, or yarn's `dependenciesMeta.<pkg>.built` (in the workspace root manifest). npm 11 and older run build scripts during install, so there is nothing to approve there.

Transitive build scripts, such as `esbuild` pulled in by Vite, follow the package manager's defaults. When `vp create` removes a third-party template's standalone `pnpm-workspace.yaml` as the app joins a pnpm monorepo, it also offers pending builds approved in that file or in the app's `pnpm.onlyBuiltDependencies` list.

### Existing directories

`vp create` refuses a target directory that holds anything besides `.git`. For built-in and bundled `@org` templates outside an existing monorepo, operating system files such as `.DS_Store`, `Thumbs.db`, and `desktop.ini` do not count. To add a Vite+ project to an existing repository, for example a Python project that needs a frontend build, pass `--keep-existing` or choose **Keep existing files and continue** in the prompt:

```bash
vp create vite:application --directory . --keep-existing
```

`vp create` generates and sets up the template in a temporary directory, then copies the result into the target:

- Existing files stay unchanged. When the template has a file at the same path, `vp create` keeps your file and lists the template file that it skipped.
- Editor configs follow the same rule: an existing `.vscode/settings.json` keeps its content and its ignore rules, and `vp create` adds only the missing editor files. Git can track the VS Code files that `vp create` added, even when `.gitignore` excludes `.vscode/`.
- An existing Vite config stays in use, whatever its extension. Next to a `vite.config.*` file, `vp create` saves the config of the template under a name that Vite does not load, such as `vite.config.template.ts`. Copy the `lint`, `fmt`, `run`, and other settings that you need into your own config, then delete that file. The `tsconfig` files, `package.json` scripts, and imports that `vp create` adds refer to your config. The same rules apply to each package directory of a monorepo template.
- `vp create` appends missing template patterns to an existing `.gitignore` or copies the template’s `.gitignore` if there is none. When one of your rules is an exception that can match an env file, such as `!.env.*`, the new rules for env files go before yours, so your rules for these files keep their effect. With `--keep-existing`, the exceptions for `.env.example`, for another env file of the template, and for VS Code settings do not expose previously ignored files in subdirectories. For example, Git can track a new `.env.example` at the project root while continuing to ignore an existing `api/.env.example`. The exception for [`.env.schema`](/guide/dotenv) applies to each directory, because a schema has no secrets.
- `vp fmt` runs only on the files that `vp create` added.
- Inside an existing Git repository, `vp create` does not initialize a new repository. When you select Git setup, it still adds the default ignore rules for `node_modules` and `.env` files. A non-interactive run sets up pre-commit hooks only with `--hooks`, because Vite+ hooks take over from the hooks in `.git/hooks`. When the project root already has a Vite config, `vp create` skips hook setup, which would add a `staged` block to that file. Without hook setup, `vp create` changes a `"prepare": "vp config"` script from the template to `vp config --no-hooks`, so neither the first dependency install nor a later one changes your hooks.

A directory that already has a `package.json`, a lockfile, or `pnpm-workspace.yaml` is an existing JavaScript project: run [`vp migrate`](/guide/migrate) there instead. `--keep-existing` supports the built-in templates and bundled `@org` templates outside an existing monorepo, except templates whose root or workspace packages depend on ESLint, Prettier, or tsup.

## Template Options

Put `vp create` options before `--` and the selected template's options after it. For example, `--template` belongs to `create-vite`, not `vp create`. Omitting the separator produces an `unexpected argument '--template'` error.

```bash
vp create vite -- --template react-ts
```

When using `npm create`, the first `--` passes arguments to `vp create`; the second passes `--template react-ts` to `create-vite`:

```bash
npm create vite-plus@latest -- vite -- --template react-ts
```

## Examples

```bash
# Interactive mode
vp create

# Create a Vite+ monorepo, application, library, or generator
vp create vite:monorepo
vp create vite:application
vp create vite:library
vp create vite:generator

# Use shorthand community templates
vp create vite
vp create @tanstack/start
vp create svelte

# Use full package names
vp create create-vite
vp create create-next-app

# Use remote templates
vp create github:user/repo
vp create https://github.com/user/template-repo
vp create gitlab:group/repo
vp create https://gitlab.com/group/subgroup/repo
```

## Code Generators

Monorepos often need to scaffold their own building blocks: a UI component, a service, or an internal package that follows house conventions. Vite+ supports this through generator packages powered by [Bingo](https://www.create.bingo/) templates.

### Scaffold a generator

Inside a Vite+ monorepo, run:

```bash
vp create vite:generator
```

This requires a monorepo workspace. If you don't have one yet, create it first with `vp create vite:monorepo`.

The scaffolded generator package contains:

- `src/template.ts` defines the template using `createTemplate` from `bingo`: an options schema built with [Zod](https://zod.dev/), and functions that return the files to generate
- `bin/index.ts` is the CLI entry. It runs Bingo's `runTemplateCli` for interactive runs and Bingo's `runTemplate` API for `vp create --no-interactive` and `--transition`

If the monorepo has a parent directory matching `generators` or `tools`, the new package is placed there by default.

### Registration

Local generators are declared in [`create.templates`](/config/create#create-templates) in the monorepo's `vite.config.ts`. This is the source of truth: only registered templates appear in the `vp create` picker.

`vp create vite:generator` registers the generator for you, adding an entry to `create.templates` in the root `vite.config.ts`.

For example, a generator named `my-generator` created in `generators/my-generator` is registered as follows:

```ts
import { defineConfig } from 'vite-plus';

export default defineConfig({
  create: {
    templates: [
      {
        name: 'my-generator',
        description: 'A starter for creating a Vite+ code generator.',
        template: './generators/my-generator',
      },
    ],
  },
});
```

Re-running is idempotent (no duplicate entries), and an existing `create.defaultTemplate` is preserved. You can also add entries by hand, for example to register a template you didn't scaffold this way. The `template` value is the generator's workspace package name, or a relative `./path` to it.

### Run a generator

Inside the monorepo, run `vp create` and pick the generator from the template list, or pass its entry `name` directly:

```bash
# Interactive mode lists registered local templates alongside the built-ins
vp create

# Run a registered template by its name
vp create component

# Pass options to the generator after --
vp create component -- --name @your-org/button
```

When the generator depends on `bingo`, `vp create` appends `--skip-requests` so it skips Bingo's outbound network requests (such as GitHub API calls). Interactive runs also get `--mode setup`, because Bingo's CLI otherwise selects transition mode in a directory that contains `.git`. `vp create` rejects `--mode transition` after `--`: use [`--transition`](#re-apply-a-generator) to update an existing project.

After the generator runs, the created package goes through the regular monorepo integration: workspace registration, dependency installation, and formatting.

### Customize a generator

Edit `src/template.ts` to define the options and the files to produce:

```ts
import { createTemplate } from 'bingo';
import { z } from 'zod';

const packageJsonSchema = z.looseObject({ name: z.string().optional() });

// Bingo reads a file as a string, or as a tuple of its contents and options.
function readPackageJson(file: unknown) {
  const contents: unknown = Array.isArray(file) ? file[0] : file;
  if (typeof contents !== 'string') {
    return undefined;
  }
  try {
    const result = packageJsonSchema.safeParse(JSON.parse(contents));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

export default createTemplate({
  options: {
    name: z.string().describe('Package name'),
    packageJson: packageJsonSchema.optional().describe('Existing package.json'),
  },
  prepare({ files }) {
    const packageJson = readPackageJson(files?.['package.json']);
    return { name: packageJson?.name, packageJson };
  },
  async produce({ options }) {
    return {
      files: {
        'package.json': JSON.stringify(
          { name: options.name, version: '0.0.0', ...options.packageJson, type: 'module' },
          null,
          2,
        ),
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
      },
    };
  },
  async setup({ options }) {
    return {
      files: {
        src: {
          'index.ts': `export const name = '${options.name}';\n`,
        },
      },
    };
  },
});
```

- `options` defines the generator's prompts and flags using Zod schemas. Bingo does not prompt for an optional option without a default, such as `packageJson`.
- `produce()` returns the [files](https://www.create.bingo/build/concepts/creations#files) that the template owns, plus optional [scripts](https://www.create.bingo/build/concepts/creations#scripts) to run after generation and [suggestions](https://www.create.bingo/build/concepts/creations#suggestions) to print for the user. Every run writes these files.
- [`setup()`](https://www.create.bingo/build/apis/create-template#setup) returns the starting files of a new project, such as source files. Only new projects get these files.
- [`prepare()`](https://www.create.bingo/build/apis/create-template#prepare) infers option values from an existing project for `--transition`. Here it reads `package.json`, so `produce()` keeps the project's own fields and sets only `type`. Use the same pattern for any file that both the template and the project change. `bin/index.ts` reads only the files in `EXISTING_FILES` for `prepare()`, so add each file that `prepare()` reads to that list.

See the [Bingo documentation](https://www.create.bingo/) for the full template API.

### Re-apply a generator

After you change a generator, re-apply it to the projects that use it with `--transition`. The generator runs in Bingo's [transition mode](https://www.create.bingo/execution/#transition-mode) against the existing files:

```bash
# Re-apply a registered generator to the package in the current directory
vp create component --transition

# Re-apply it to another package
vp create component --transition --directory packages/button

# Re-apply it to the workspace root package, from the root
vp create component --transition --directory .

# Run a generator by its path instead of its create.templates name
vp create ./tools/component --transition

# Re-apply a generator that the project installs from npm
vp create @your-org/generator --transition
```

`vp create` looks up the template name in this order:

1. An entry in `create.templates`.
2. A workspace package.
3. A package in `node_modules`, found from the target package and the current directory up to the workspace root. `vp create` tries the name as given, then its `create-` form.

An installed generator runs at the version in the lockfile. To roll out a new template version, update the dependency, then re-apply the generator.

`vp create` selects the package to update:

- `--directory` names an existing package directory, relative to the current directory.
- Without `--directory`, it uses the package that contains the current directory.
- At the root of a monorepo, interactive mode asks for the package. Non-interactive mode requires `--directory`. Pass `--directory .` to update the root package. A `pnpm-workspace.yaml` that holds only settings, such as `allowBuilds`, does not make a monorepo.
- The target cannot be the generator package itself.
- The target must be in the git repository of the workspace. A submodule, a nested repository, or a directory behind a symlink cannot be a target.

`--transition` uses git to review and restore the changes, so the project must be in a git repository with no uncommitted changes. `vp create` then:

1. Runs the generator in the package directory with `--mode transition`.
2. Formats the changed files.
3. Lists the changed files with the count of added, modified, and deleted files, and warns about changed files outside the target package. The generator has already written the files at this step. In interactive mode, `vp create` asks whether to keep them, show the diff, or restore the previous files. The diff opens in the pager from the git configuration, such as `core.pager` or `GIT_PAGER`, and the prompt returns when you quit the pager. Cancel the prompt to restore the previous files. With `--no-interactive`, it keeps the changes without a prompt.
4. Installs dependencies when a `package.json` changed. Gated build scripts of the target's direct dependencies get the same prompt and guidance as in a [new project](#dependency-build-scripts), and `--approve-builds` approves them. When the install fails, `vp create` keeps the changes and exits with 1.

When the generator exits with an error or stops on Ctrl-C, `vp create` restores the previous files. In interactive mode, it asks first, so you can keep the partial result to inspect it. A generator that moves HEAD, for example with `git update-ref`, gets the same restore, and `vp create` prints the `git reset --soft` command that moves HEAD back.

The generator overwrites each file that `produce()` returns and leaves the files that only `setup()` returns. The summary, diff, and restore exclude ignored files that existed before the run, and new files that the ignore rules match both before and after it. If the generator creates a file and adds a rule to ignore it, `vp create` lists its path in the summary and removes it on restore. It does not store the file's contents in Git or show them in the diff.

`vp create` puts the git index back after the generator runs, so a file that the generator stages stays an unstaged change. Review the result with `git status` and `git diff`. To undo a transition you kept, `vp create` suggests `git stash --include-untracked` when the repository had no uncommitted changes, or `git restore` from the files before the run under `--allow-dirty`. Neither command removes newly ignored files. Delete those files separately. When the generator changes nothing, `vp create` reports that the package has no changes.

Without a template name, interactive mode shows a picker over the Bingo generators in `create.templates` and the generators that the target package or the root `package.json` depends on. At the root of a monorepo, it asks for the package first, so an installed generator resolves from that package. Pass options that `prepare()` cannot infer after `--`. Pass `--allow-dirty` to run with uncommitted changes. `vp create` records them before the run, so the restore option puts them back.

Bingo's CLI treats a project as a new copy of the template when the project's `package.json` names the repository in the template's `about.repository`. It then deletes every file except `.git`, ignored files included, deletes the local tags, and amends HEAD. `vp create` runs the generator with a git setting that makes `git status` and `git commit` fail, so Bingo stops before it deletes a file, and a generator cannot commit. `vp create` also refuses to run an installed generator when its `package.json` names the same `repository` as the target package.

#### Update an older generator

Generators scaffolded before `--transition` existed do not support it:

- With `--no-interactive`, they fail with `Unknown option '--mode'`.
- In interactive mode, they pass `--mode transition` to Bingo's CLI. Bingo then writes every file that `produce()` returns over the project, source files included.

Update a generator before you re-apply it:

1. Scaffold a new generator with `vp create vite:generator`, then copy its `bin/index.ts` into the old generator.
2. Copy the options that you added to `parseArgs` in the old `bin/index.ts` into `templateOptions` in the new one.
3. Move the files that a project changes after creation, such as source files, from `produce()` to `setup()`.
4. Add a `prepare()` that infers the options from the existing files. Add each file that it reads to `EXISTING_FILES` in `bin/index.ts`.

A generator runs with `node`, which strips TypeScript types only outside `node_modules`. Keep generators in the workspace, or compile the `bin` entry of a published generator to JavaScript, for example with `vp pack bin/index.ts`. `vp create` stops with an error when an installed generator has a TypeScript `bin`, and leaves such generators out of the picker.

`vp create` also stops when an installed generator has several `bin` entries and none has the package name, because it cannot tell which one runs the generator. Update the dependency to a version that supports `--transition`. A generator from `vp create vite:generator` has one `bin`.

## Organization Templates

An organization can publish a curated set of templates under a single npm scope by shipping an `@org/create` package whose `package.json` carries a `createConfig.templates` manifest. Once published, `vp create @org` opens an interactive picker over those templates.

### Pick from an org

```bash
# Open an interactive picker over @your-org/create's manifest
vp create @your-org

# Run a specific manifest entry directly
vp create @your-org:web

# Pin to an exact version or a dist-tag
vp create @your-org@1.2.3
vp create @your-org:web@next

# Set the org as the default for a repo (see create.defaultTemplate config)
vp create
```

Behind the scenes, `vp create @org` maps to `@org/create` (the existing npm `create-*` convention). If that package has no `createConfig.templates` field, Vite+ falls back to running the package normally — so adopting the manifest is zero-risk for orgs that already publish `@org/create`.

Private registries work automatically: Vite+ reads `.npmrc` files from the project root and `~/`, honoring `@your-org:registry=...` scope mappings and `//host/:_authToken=...` credentials.

### Authoring `@org/create`

There are two common layouts. Pick the one that matches the org's template count and release cadence.

**Bundled (recommended for most orgs).** All templates live as subdirectories of `@org/create` itself. Manifest entries use relative `./path` values. One repo, one publish, one versioning story — the same pattern used by `create-vite` and `create-next-app`.

```
@your-org/create/
├── package.json              # "createConfig": { "templates": [{ "template": "./templates/web" }, ...] }
├── templates/
│   ├── web/
│   │   ├── package.json
│   │   └── src/...
│   └── library/...
└── README.md
```

**Manifest-only.** When the org already publishes independent `@org/template-*` packages (or hosts its templates on GitHub or GitLab), `@org/create` stays a thin index.

```
@your-org/create/
├── package.json              # "createConfig": { "templates": [{ "template": "@your-org/template-web" }, ...] }
└── README.md
```

The two layouts can be mixed — a manifest can point most entries at external packages and keep a few as bundled subdirectories.

Optionally, provide a `bin` script so `npm create @org` (the legacy path) keeps working for non-Vite+ users. `vp create @org` reads the manifest directly and never runs the `bin`.

### Manifest schema

The manifest lives at `createConfig.templates` in `@org/create`'s `package.json`:

```json
{
  "name": "@your-org/create",
  "version": "1.0.0",
  "createConfig": {
    "templates": [
      {
        "name": "monorepo",
        "description": "Monorepo",
        "template": "@your-org/template-monorepo",
        "monorepo": true
      },
      {
        "name": "web",
        "description": "Web app template (Vite + React)",
        "template": "@your-org/template-web"
      },
      {
        "name": "demo",
        "description": "Bundled demo template",
        "template": "./templates/demo"
      }
    ]
  }
}
```

Each entry supports:

| Field         | Required | Notes                                                                                                                                                                                                                                  |
| ------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | yes      | Kebab-case identifier. Used by `vp create @org:<name>` for direct selection. Must be unique within the array.                                                                                                                          |
| `description` | yes      | One-line description shown in the picker.                                                                                                                                                                                              |
| `template`    | yes      | An npm specifier (`@org/template-foo`, optionally `@version`), a GitHub or GitLab repository, a `vite:*` builtin, a local workspace package name, or a relative path (`./templates/foo`) that resolves against the `@org/create` root. |
| `monorepo`    | no       | If `true`, marks this entry as a monorepo-creating template. Hidden from the picker when `vp create` runs inside an existing monorepo, mirroring the built-in `vite:monorepo` filter.                                                  |

An invalid manifest is a hard error, not a silent fall-through — a maintainer who shipped a manifest should hear about the offending field, e.g. `@your-org/create: createConfig.templates[2].template must be a non-empty string`.

### Bundled subdirectory templates

Relative `./...` paths resolve against the enclosing `@org/create` package root — **not** the user's cwd. The referenced directory is copied into the target project as-is (no template-engine processing); the only exception is that a small set of underscore-prefixed scaffold files (`_gitignore`, `_npmrc`, `_yarnrc.yml`) are renamed to their dotfile equivalents. Paths that escape the package root are rejected.

### Make the org the default in a repo

Commit this in `vite.config.ts` at the project root:

```ts
import { defineConfig } from 'vite-plus';

export default defineConfig({
  create: { defaultTemplate: '@your-org' },
});
```

Now `vp create` (with no argument) drops straight into the `@your-org` picker. See [`create.defaultTemplate`](/config/create) for details.

The picker always appends a trailing **Vite+ built-in templates** entry so `vite:monorepo` / `vite:application` / `vite:library` / `vite:generator` stay reachable from the picker — selecting it routes to the standard built-in flow. For scripts and CI, explicit specifiers (`vp create vite:library`) bypass the configured default.

### Non-interactive inspection

`vp create @org --no-interactive` prints the manifest as a table and exits 1:

```
A template name is required when running `vp create @your-org` in non-interactive mode.

Available templates in @your-org/create:

  NAME     DESCRIPTION                          TEMPLATE
  web      Web app template (Vite + React)      @your-org/template-web
  library  TypeScript library template          @your-org/template-library
  demo     Bundled demo template                ./templates/demo

Examples:
  # Scaffold a specific template from the org
  vp create @your-org:web --no-interactive

  # Or use a Vite+ built-in template
  vp create vite:application --no-interactive
```

### Publishing checklist

1. Create `@org/create` (scoped npm package) if you don't already have one.
2. Add a `createConfig.templates` array to `package.json`. (Bundle the templates under `./templates/...` or point at external packages.)
3. (Optional) Provide a `bin` launcher for `npm create @org` compatibility.
4. Publish.
5. Verify: `vp create @org --no-interactive` prints the manifest table; `vp create @org` opens the picker.
6. (Optional) Commit `create: { defaultTemplate: '@org' }` in your internal template repos.
