# create_generator_monorepo

Scaffolds a generator, installs its deps (so its `bin/index.ts` can import
`bingo`), then runs it through the registered `create.templates` entry. The
`vp install` step is what lets a scaffolded artifact run in the isolated
runner without the legacy symlink-all-node_modules behavior.

## `vp create vite:generator --no-interactive --directory tools/my-generator`

scaffold a generator; auto-registers it in create.templates

```
◇ Scaffolded tools/my-generator with generator scaffold
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Next: cd tools/my-generator && vp run
```

## `vpt print-file vite.config.ts`

create.templates entry appended, existing defaultTemplate preserved

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  create: {
    defaultTemplate: "@acme",
    templates: [
      {
        name: "my-generator",
        description: "A starter for creating a Vite+ code generator.",
        template: "./tools/my-generator",
      },
    ],
  },
});
```

## `vpt print-file tools/my-generator/package.json`

generator package (bingo dependency is the run hint; no marker keyword)

```
{
  "name": "my-generator",
  "version": "0.0.0",
  "private": true,
  "description": "A starter for creating a Vite+ code generator.",
  "keywords": [
    "vite-plus-generator"
  ],
  "bin": "./bin/index.ts",
  "type": "module",
  "scripts": {
    "test": "vp test",
    "dev": "node bin/index.ts"
  },
  "dependencies": {
    "bingo": "^0.17.0",
    "bingo-fs": "^0.9.0",
    "zod": "^4.4.3"
  },
  "devDependencies": {
    "@types/node": "catalog:",
    "typescript": "catalog:"
  },
  "engines": {
    "node": ">=22.18.0"
  }
}
```

## `vpt cp -r generators/cli-generator tools/cli-generator`


## `vpt cp -r projects/legacy-app tools/legacy-app`


## `vp install`

install workspace deps so the generator's bin can import bingo


## `vp exec node assert_noninteractive.mjs`

assert missing arguments fail without prompts, existing files survive, and both modes generate files


## `vp create my-generator --no-interactive -- --name demo-pkg`

missing directory fails without entering Bingo prompts

**Exit code:** 1

```
◇ Generating project…
● Running: node <workspace>/tools/my-generator/bin/index.ts --name demo-pkg --skip-requests
Missing --directory. Pass generator options after -- in vp create.
```

## `vp create my-generator --no-interactive -- --directory missing-name`

missing required template option fails before creating its directory

**Exit code:** 1

```
◇ Generating project…
● Running: node <workspace>/tools/my-generator/bin/index.ts --directory missing-name --skip-requests
Missing or invalid template options: --name. Pass them after -- in vp create.
```

## `vpt stat-file tools/missing-name --assert missing`

```
tools/missing-name: missing
```

## `vp create my-generator --no-interactive -- --name demo-pkg --directory demo-pkg --offline`

resolve via the registered create.templates entry

```
◇ Generating project…
● Running: node <workspace>/tools/my-generator/bin/index.ts --name demo-pkg --directory demo-pkg --offline --skip-requests
◇ Monorepo integration...
● Installing dependencies...
● Dependencies installed
● Formatting code...
● Code formatted
◇ Scaffolded tools/demo-pkg
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Next: cd tools/demo-pkg && vp run
```

## `vpt print-file tools/demo-pkg/package.json`

generated next to the generator under tools/, not the apps/ parent

```
{
  "name": "demo-pkg",
  "version": "0.0.0",
  "type": "module"
}
```

## `vpt print-file tools/demo-pkg/src/index.ts`

```
export const name = "demo-pkg";
```

## `vp create my-generator --no-interactive -- --mode transition --directory demo-pkg --offline`

setup rejects a forwarded --mode transition, which would update tools/demo-pkg without the checks of --transition

**Exit code:** 1

```
■ --mode transition after -- updates an existing project without the checks of --transition. Run vp create ./tools/my-generator --transition instead
Failed to generate code
```

## `vpt write-file .gitignore 'node_modules
.env.local
'`


## `vpt write-file tools/legacy-app/.env.local 'SECRET=1
'`


## `git init -q`


## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm init`


## `git tag v1`


## `vp create ./tools/cli-generator --transition --no-interactive --directory tools/legacy-app -- --offline`

the template names the repository of tools/legacy-app: --transition stops Bingo's CLI before it deletes the files

**Exit code:** 1

```
◇ Re-applying ./tools/cli-generator to tools/legacy-app
● Running: node <workspace>/tools/cli-generator/bin/index.mjs --offline --skip-requests --mode transition
┌  cli-generator@1.0.0 │
●  Learn more on:
│    https://github.com/acme/acme-app
│
◇  Running with mode --transition
│
│  --offline enabled. You'll need to git push any changes manually.
│
●  Tip: to run again with the same input values, use: npx cli-generator --offline --skip-requests --mode
│
■  Error: Transitioning a repository cloned from acme/acme-app clears all of its files, but it couldn't be determined whether this one has uncommitted changes. Make sure git is installed and this is a git repository, then re-run.
│
└  Operation cancelled. Exiting - maybe another time? 👋

■ The generator exited with code 1
● If the generator reports Unknown option '--mode', it predates --transition. Update it as described in https://viteplus.dev/guide/create#re-apply-a-generator
● If Bingo reports that it clears all files of a repository cloned from acme/acme-app, the template names that repository in about.repository. --transition stopped Bingo before it deleted files. Re-apply such a template through Bingo's runTemplate API, as generators from vp create vite:generator do.
Transition failed
```

## `git status --short`

no files changed

```
```

## `vpt print-file tools/legacy-app/.env.local`

the ignored file is still there

```
SECRET=1
```

## `git tag --list`

and so is the tag

```
v1
```

## `vp create my-generator --transition --no-interactive --directory tools/demo-pkg`

the generated project is up to date with its generator

```
◇ Re-applying my-generator (./tools/my-generator) to tools/demo-pkg
● Running: node <workspace>/tools/my-generator/bin/index.ts --skip-requests --mode transition
◇ No changes: tools/demo-pkg matches my-generator
● A transition re-applies the files that produce() returns. Files that only setup() returns stay as they are.
```

## `vp create my-generator --transition --no-interactive`

at the monorepo root, non-interactive mode asks for --directory instead of updating the root package

**Exit code:** 1

```
■ Choose the package to update with --directory
● For example: vp create <template> --transition --directory packages/web
● Pass --directory . to update the workspace root package.
No files changed
```

## `vp create my-generator --transition --no-interactive --directory tools/my-generator`

the generator package itself is not a target

**Exit code:** 1

```
■ tools/my-generator is the generator package
● --transition updates a project that the generator created, not the generator itself.
● Choose that project with vp create <template> --transition --directory <dir>
No files changed
```

## `vpt replace-file-content tools/demo-pkg/tsconfig.json '"strict": true' '"strict": false'`


## `vp create my-generator --transition --no-interactive --directory tools/demo-pkg`

uncommitted changes stop the transition before the generator runs

**Exit code:** 1

```
■ Cannot re-apply a template with uncommitted changes
● M tools/demo-pkg/tsconfig.json
● Commit or stash them, or pass --allow-dirty.
No files changed
```

## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qam 'loosen strict'`


## `vp create my-generator --transition --no-interactive --directory tools/demo-pkg`

the transition writes the files from produce() again

```
◇ Re-applying my-generator (./tools/my-generator) to tools/demo-pkg
● Running: node <workspace>/tools/my-generator/bin/index.ts --skip-requests --mode transition
◇ 1 file changed
  M tools/demo-pkg/tsconfig.json
◇ Re-applied my-generator to tools/demo-pkg
→ Review: git status --short && git diff
→ Undo: git stash --include-untracked
```

## `git status --short`

only tsconfig.json changed; produce() keeps the package.json fields, and src/ comes from setup()

```
 M tools/demo-pkg/tsconfig.json
```

## `vpt replace-file-content tools/demo-pkg/tsconfig.json '"declaration": true' '"declaration": false'`


## `vp create ./tools/my-generator --transition --no-interactive --allow-dirty --directory tools/demo-pkg`

a path selects the generator; --allow-dirty still reports a dirty file that the generator writes again

```
◇ Re-applying ./tools/my-generator to tools/demo-pkg
● Running: node <workspace>/tools/my-generator/bin/index.ts --skip-requests --mode transition
◇ 1 file changed
  M tools/demo-pkg/tsconfig.json
◇ Re-applied ./tools/my-generator to tools/demo-pkg
→ Review: git status --short && git diff
→ Undo: git restore --source=<tree> --worktree -- :/
```
