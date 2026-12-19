# keep

## `vp migrate --no-hooks --no-agent --no-editor`

the user selects Keep esbuild. The screen after the prompt holds spinner frames, so the step omits it


## `vpt print-file package.json`

esbuild is a devDependency again

```
{
  "name": "migration-esbuild-minify",
  "private": true,
  "packageManager": "npm@11.13.0",
  "devDependencies": {
    "esbuild": "^0.28.0",
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  }
}
```

## `vpt print-file vite.config.ts`

the config still selects esbuild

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
    minify: 'esbuild',
    cssMinify: 'esbuild',
  },
});
```
