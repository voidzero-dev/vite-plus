# retry_after_tsup_abort

An inline tsup config stops the migration after the esbuild prompt. The retry must still see the esbuild minification.

## `vpt cp package.json package.json.orig`


## `vpt json-edit package.json devDependencies.tsup ^8.5.0`


## `vpt json-edit package.json tsup '{"entry":["src/index.ts"]}'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the inline tsup config stops the migration

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

● tsup configuration detected. Auto-migrating to tsdown...
● esbuild minification detected. Switching to Oxc and Lightning CSS...
▲ Automatic tsup migration was skipped because these inline tsup configs cannot be migrated automatically:
    package.json#tsup
● Resolve this inline configuration manually:
    1. Move each `package.json#tsup` configuration into `pack` in `vite.config.*`.
    2. Do not run `tsdown-migrate`. Vite+ Pack does not read `package.json#tsdown`.

  Use the tsdown migration skill for guidance:
    https://github.com/rolldown/tsdown/blob/main/skills/tsdown-migrate/SKILL.md
Complete the tsup migration manually, then re-run `vp migrate`.
```

## `vpt print-file vite.config.ts`

the stopped migration does not change the config

```
import { defineConfig } from 'vite';

export default defineConfig({
  esbuild: {
    drop: ['console'],
  },
  build: {
    // Vite 7 installs esbuild, so this config builds before the migration.
    minify: 'esbuild',
    cssMinify: 'esbuild',
  },
});
```

## `vpt cp package.json.orig package.json`

the user removes tsup


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the retry switches the minifiers and warns about `esbuild.drop`

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc and Lightning CSS...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied, 1 file had imports rewritten
• Minification switched from esbuild to Oxc and Lightning CSS
! Warnings:
  - vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```
