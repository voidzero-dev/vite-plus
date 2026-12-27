# migration_chdir_check_fix

The same projects with a leading `-C`, which changes the directory of `vp` but not of the shell.

## `git init`


## `vp -C foo migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp -C foo check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vp -C foo check --fix`

the suggested command

```
VITE+ - The Unified Toolchain for the Web

pass: Formatting completed for checked files (<duration>)
pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt print-file foo/index.ts neighbor/index.ts`

```
export const value = "foo";
export const value = 'neighbor'
```

## `vpt write-file bar/package.json '{ "name": "bar", "private": true, "devDependencies": { "vite-plus": "1.8.0" }, "packageManager": "pnpm@11.0.0" }'`


## `vpt write-file bar/node_modules/vite-plus/package.json '{ "name": "vite-plus", "version": "1.8.0", "type": "module" }'`


## `vp -C bar migrate --no-interactive`

the global CLI replaces an older local CLI

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  1.8.0 → <version>
    vite             → <version>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp -C bar check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```
