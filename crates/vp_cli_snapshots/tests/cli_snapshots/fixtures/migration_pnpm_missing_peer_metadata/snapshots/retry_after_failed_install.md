# retry_after_failed_install

A failed install leaves the Vite peer undecided. The next migration retries, reads the library metadata, and removes the provisional Vitest.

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
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  }
}
```

## `vpt rm .pnpmfile.cjs`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt stat-file node_modules/library/package.json --assert file`

```
node_modules/library/package.json: file
```

## `pnpm install --frozen-lockfile --ignore-scripts`


## `vpt print-file package.json`

```
{
  "name": "missing-peer-metadata",
  "private": true,
  "type": "module",
  "devDependencies": {
    "library": "file:./library",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@10.33.0"
}
```
