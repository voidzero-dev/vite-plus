# migration_pack_native_preview_npm

The library inherits the root CLI. After `npm ci`, `vp pack` must load the upgraded compiler while a tool keeps its own TypeScript 5 dependency.

## `npm pack ./compiler-tool --ignore-scripts`


## `npm install --ignore-scripts`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus   latest → <version>
    typescript         → 7.1.2
✓ Dependencies installed in <duration>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `npm ci --ignore-scripts`


## `node check-compiler.cjs`


## `vpt print-file packages/lib/package.json`

```
{
  "name": "lib",
  "private": true,
  "type": "module",
  "devDependencies": {
    "typescript": "~5.9.3"
  }
}
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```

## `cd packages/lib && vp pack`

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Build start
ℹ Emit types with typescript@<version>
ℹ dist/index.mjs    <size> kB │ gzip: <size> kB
ℹ dist/index.d.mts  <size> kB │ gzip: <size> kB
ℹ 2 files, total: <size> kB
✔ Build complete in <duration>
```

## `vpt print-file packages/lib/dist/index.d.mts`

```
export declare const answer = 42;
```
