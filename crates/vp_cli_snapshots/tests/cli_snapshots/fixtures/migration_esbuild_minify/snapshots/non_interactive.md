# non_interactive

Vite 8 no longer installs esbuild, so the migration switches esbuild minification to the built-in minifiers.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

a non-interactive run switches without a prompt and warns about the esbuild settings that Oxc ignores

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

## `vpt print-file vite.config.ts`

both minifier options are `true`, and the comment stays

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  esbuild: {
    drop: ['console'],
  },
  build: {
    // Vite 7 installs esbuild, so this config builds before the migration.
    minify: true,
    cssMinify: true,
  },
});
```

## `vpt print-file package.json`

the migration does not add esbuild

```
{
  "name": "migration-esbuild-minify",
  "private": true,
  "packageManager": "npm@11.13.0",
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  }
}
```
