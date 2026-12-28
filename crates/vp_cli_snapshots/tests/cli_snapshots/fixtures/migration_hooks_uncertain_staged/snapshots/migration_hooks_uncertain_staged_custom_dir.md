# migration_hooks_uncertain_staged_custom_dir

The `prepare` script selects the hooks directory, so a later migration completes the setup there.

## `git init`


## `vpt json-edit package.json scripts.prepare 'vp config --hooks-dir .config/hooks'`


## `vp migrate --no-interactive --hooks`

only the dispatcher is set up

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Git hooks configured
• Package manager settings configured
→ Manual follow-up:
  - Migration added no pre-commit hook, because `staged` in vite.config.ts does not have its rules written in place. If the project needs one, add a hook that runs `vp staged` only when there are rules, see https://viteplus.dev/guide/commit-hooks#vp-staged
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt write-file vite.config.ts 'export default { fmt: {}, staged: { '\''*'\'': '\''vp fmt --check'\'' } };
'`


## `vp migrate --no-interactive --hooks`

the rules are in place now, so the hook is added

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite   → <version>
• Git hooks configured
```

## `git config --local core.hooksPath`

```
.config/hooks/_
```

## `vpt print-file .config/hooks/pre-commit`

```
vp staged
```

## `vpt print-file package.json`

the `prepare` script is unchanged

```
{
  "devDependencies": {
    "vite-plus": "<version>"
  },
  "devEngines": {
    "packageManager": {
      "name": "npm",
      "onFail": "download",
      "version": "11.16.0"
    }
  },
  "name": "migration-hooks-uncertain-staged",
  "scripts": {
    "prepare": "vp config --hooks-dir .config/hooks"
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  }
}
```

## `vpt stat-file .vite-hooks --assert missing`

```
.vite-hooks: missing
```

## `git add vite.config.ts`


## `git -c commit.gpgsign=false commit --quiet -m test`

the failing rule should stop the commit

**Exit code:** 1

```
⚠ Skipping backup because there’s no initial commit yet. This might result in data loss.

✖ vp fmt --check
✖ Failed to run tasks for staged files!

✖ vp fmt --check:
Checking formatting...

vite.config.ts (<duration>)

Format issues found in above 1 files. Run without `--check` to fix.
Finished in <duration> on 1 files using <n> threads.
VITE+ - pre-commit script failed (code 1)
```
