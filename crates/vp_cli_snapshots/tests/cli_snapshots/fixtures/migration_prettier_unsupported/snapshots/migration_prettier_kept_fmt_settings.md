# migration_prettier_kept_fmt_settings

Prettier options that need a manual merge into the `fmt` settings. The suggested command and the commit hook must not format with Oxfmt.

## `git init`


## `vpt rm .prettierrc.yml`

```
```

## `vpt write-file .prettierrc.json '{ "semi": false }'`


## `vpt write-file vite.config.ts 'export default { fmt: { singleQuote: true } }'`


## `vpt json-edit package.json devDependencies.vite-plus latest`


## `vp migrate --full --no-interactive --no-agent`

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• 1 config update applied
• Git hooks configured
• Package manager settings configured
! Warnings:
  - Kept Prettier because vite.config.ts already has a fmt config. Move the Prettier options into it manually, then remove Prettier.
→ Manual follow-up:
  - Run `vp check --fix --no-fmt` for new lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vp check --fix --no-fmt`

the suggested command

```
VITE+ - The Unified Toolchain for the Web

pass: Found no warnings or lint errors in 2 files (<duration>, <n> threads)
```

## `git add index.js`


## `vp staged`

the commit hook

```
⚠ Skipping backup because there’s no initial commit yet. This might result in data loss.

✔ vp check --fix --no-fmt
```

## `vpt print-file index.js`

```
export const value={answer:42}
```
