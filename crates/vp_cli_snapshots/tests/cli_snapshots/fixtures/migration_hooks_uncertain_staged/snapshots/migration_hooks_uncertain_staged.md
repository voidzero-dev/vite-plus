# migration_hooks_uncertain_staged

The `staged` value can be `undefined`, so a pre-commit hook with `vp staged` would stop each commit.

## `git init`


## `vp migrate --no-interactive --hooks`

hooks should be skipped with a warning

```
VITE+ - The Unified Toolchain for the Web

▲ ⚠ Skipped git hooks setup because `staged` in vite.config.ts does not have its rules written in place. Without rules, each commit fails. Write the rules there, or add a hook that runs `vp staged` only when there are rules, see https://viteplus.dev/guide/commit-hooks#vp-staged
◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file package.json`

no `prepare` script was added

```
{
  "name": "migration-hooks-uncertain-staged",
  "devDependencies": {
    "vite-plus": "<version>"
  },
  "devEngines": {
    "packageManager": {
      "name": "npm",
      "version": "<version>",
      "onFail": "download"
    }
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  }
}
```

## `git add vite.config.ts`


## `git -c commit.gpgsign=false commit --quiet -m test`

the commit should succeed

```
```

## `vpt write-file .vite-hooks/pre-commit 'if [ -n "$CHECK_STAGED" ]; then vp staged; fi'`


## `vp migrate --no-interactive --hooks`

a hook that checks the same condition is set up

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite   → <version>
• Git hooks configured
```

## `git -c commit.gpgsign=false commit --quiet --allow-empty -m test`

the commit should succeed with the hook

```
```

## `git config core.hooksPath`

```
.vite-hooks/_
```
