# migration_release_age_npm

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
✓ Dependencies installed in <duration>
• 1 config update applied
```

## `vpt print-file .npmrc`

```
# Project settings
min-release-age=7
min-release-age-exclude[]=vite-plus
min-release-age-exclude[]=my-internal-package
min-release-age-exclude[]=@voidzero-dev/*
min-release-age-exclude[]=oxlint
min-release-age-exclude[]=@oxlint/*
min-release-age-exclude[]=tsrs
min-release-age-exclude[]=@tsrs/*
min-release-age-exclude[]=oxfmt
min-release-age-exclude[]=@oxfmt/*
min-release-age-exclude[]=vitest
min-release-age-exclude[]=@vitest/*
```

## `vpt stat-file node_modules/vite-plus/package.json --assert file`

```
node_modules/vite-plus/package.json: file
```
