# development_mode_helper

A helper selects esbuild only outside the default production build.

## `vpt write-file vite.config.ts 'const getBuild = (mode) => ({ minify: mode === '\''production'\'' ? true : '\''esbuild'\'' });

export default ({ mode }) => ({ build: getBuild(mode) });
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

`vp build` does not need esbuild, so the check does not warn

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
```
