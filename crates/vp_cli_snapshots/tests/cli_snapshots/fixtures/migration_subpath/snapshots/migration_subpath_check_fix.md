# migration_subpath_check_fix

An independent Vite+ project inside another one. The suggested command must not change files of the outer project.

## `git init`


## `vp migrate foo --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated foo to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp -C foo check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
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
