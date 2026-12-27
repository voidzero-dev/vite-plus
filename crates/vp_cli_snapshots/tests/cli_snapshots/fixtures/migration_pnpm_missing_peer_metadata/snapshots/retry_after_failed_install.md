# retry_after_failed_install

After an install fails, the manifest already provides Vite for a manual install. Vitest then resolves to the runner used by Vite+.

## `vpt write-file .pnpmfile.cjs 'throw new Error('\''intentional install failure'\'');
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

●
■  ERROR  Error during pnpmfile execution. pnpmfile: "<workspace>/.pnpmfile.cjs". Error: "intentional install failure".
  For help, run: pnpm help install

● You may need to run "vp install" manually in <workspace>
warn: Dependency installation failed (exit code 1). Run `vp install` manually in <workspace> to resync node_modules.
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
! Warnings:
  - Dependency installation failed (exit code 1). Run `vp install` manually in <workspace> to resync node_modules.
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file package.json`

```
{
  "name": "missing-peer-metadata",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@10.33.0",
  "devDependencies": {
    "library": "file:./library",
    "vite": "catalog:",
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  }
}
```

## `vpt rm .pnpmfile.cjs`


## `vp install --no-frozen-lockfile --ignore-scripts`


## `node -e 'const { createRequire } = require('\''node:module'\''); const cli = createRequire(require.resolve('\''vite-plus/package.json'\'')); require('\''node:assert/strict'\'').equal(require.resolve('\''vitest'\''), cli.resolve('\''vitest'\''));'`

```
```
