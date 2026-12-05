# cancel

## `vp migrate --no-hooks --no-agent --no-editor`

the prompt selects Oxc and Lightning CSS by default. Escape cancels the migration before it changes a file

**→ expect-milestone:** `select:esbuild-minify:0`

```
VITE+ - The Unified Toolchain for the Web

› Switch esbuild minification to Oxc and Lightning CSS?
    Vite 8 no longer installs esbuild. vite.config.ts sets build.minify and build.cssMinify to 'esbuild'.
    Oxc does not apply esbuild.drop.
  › Switch to Oxc and Lightning CSS: recommended
    Keep esbuild
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `down`

**→ expect-milestone:** `select:esbuild-minify:1`

```
VITE+ - The Unified Toolchain for the Web

› Switch esbuild minification to Oxc and Lightning CSS?
    Vite 8 no longer installs esbuild. vite.config.ts sets build.minify and build.cssMinify to 'esbuild'.
    Oxc does not apply esbuild.drop.
    Switch to Oxc and Lightning CSS
  › Keep esbuild: add esbuild to devDependencies
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `escape`

**→ expect-milestone:** `select:esbuild-minify:cancel`

```
VITE+ - The Unified Toolchain for the Web

■ Switch esbuild minification to Oxc and Lightning CSS?
    Vite 8 no longer installs esbuild. vite.config.ts sets build.minify and build.cssMinify to 'esbuild'.
    Oxc does not apply esbuild.drop.
  Keep esbuild
```

```
VITE+ - The Unified Toolchain for the Web

■ Switch esbuild minification to Oxc and Lightning CSS?
    Vite 8 no longer installs esbuild. vite.config.ts sets build.minify and build.cssMinify to 'esbuild'.
    Oxc does not apply esbuild.drop.
  Keep esbuild

Operation cancelled
```

## `vpt print-file vite.config.ts`

the config is unchanged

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
