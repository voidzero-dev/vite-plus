# migration_hooks_uncertain_staged_lifecycle

The project already runs `vp config`, and the next command of its `prepare` script fails without `core.hooksPath`.

## `git init`


## `vpt write-file package.json '{
  "name": "migration-hooks-uncertain-staged-lifecycle",
  "private": true,
  "type": "module",
  "scripts": {
    "prepare": "vp config --hooks-dir .vite-hooks && git config core.hooksPath"
  },
  "devDependencies": {
    "vite-plus": "latest"
  },
  "packageManager": "pnpm@12.11.2"
}
'`


## `vpt write-file .gitignore 'node_modules
'`


## `vp migrate --no-interactive --hooks --no-agent --no-editor`

the install should pass, and no pre-commit hook is added

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• Git hooks configured
• Package manager settings configured
→ Manual follow-up:
  - Migration added no pre-commit hook, because `staged` in vite.config.ts does not have its rules written in place. If the project needs one, add a hook that runs `vp staged` only when there are rules, see https://viteplus.dev/guide/commit-hooks#vp-staged
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `git config --local core.hooksPath`

```
.vite-hooks/_
```

## `vpt list-dir .vite-hooks`

```
_
```

## `git add vite.config.ts`


## `git -c commit.gpgsign=false commit --quiet -m test`

the commit should succeed

```
```

## `vp migrate --no-interactive --full --no-agent --no-editor`

the next migration has nothing to set up

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
