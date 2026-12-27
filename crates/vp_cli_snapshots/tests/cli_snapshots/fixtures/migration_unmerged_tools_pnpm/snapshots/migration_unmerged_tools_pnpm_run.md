# migration_unmerged_tools_pnpm_run

Web keeps Oxlint, and Demo uses the config of Web. `pnpm run` in Demo finds the tools of Demo and of the root, but not those of Web.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied
! Warnings:
  - Kept oxlint because `vp lint` does not read packages/web/.oxlintrc.json. Scripts that use it still run oxlint. Move the settings to the `lint` block of the Vite config in the same directory, then run `vp migrate` again.
  - Failed to merge packages/web/.oxlintrc.json into packages/web/vite.config.ts
→ Manual follow-up:
  - Please complete the merge manually and follow the instructions in the documentation: https://viteplus.dev/config/
```

## `vpt print-file package.json`

```
{
  "name": "migration-unmerged-tools-pnpm",
  "private": true,
  "scripts": {
    "lint": "vp lint",
    "lint:web": "cd packages/web && oxlint > report.txt"
  },
  "devDependencies": {
    "oxlint": "file:./tools/oxlint",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@11.24.0"
}
```

## `vpt print-file packages/web/examples/demo/package.json`

```
{
  "name": "demo",
  "private": true,
  "scripts": {
    "lint": "oxlint"
  }
}
```

## `pnpm install --no-frozen-lockfile --ignore-scripts`


## `pnpm --dir packages/web/examples/demo run lint`

exits with code 127 without the dependency in the root

```
$ oxlint
standalone oxlint
```
