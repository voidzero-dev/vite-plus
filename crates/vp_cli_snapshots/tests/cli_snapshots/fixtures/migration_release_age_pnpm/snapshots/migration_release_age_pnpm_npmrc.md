# migration_release_age_pnpm_npmrc

pnpm 10 also reads the release age from .npmrc. A second run finds nothing to do.

## `vpt json-edit package.json packageManager pnpm@10.33.2`


## `vpt write-file .npmrc 'minimum-release-age=10080
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  1.10.0 → <version>
    vite              → <version>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file pnpm-workspace.yaml`

```
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: 'catalog:'
minimumReleaseAgeExclude:
  - vite-plus
  - '@voidzero-dev/*'
  - oxlint
  - '@oxlint/*'
  - tsrs
  - '@tsrs/*'
  - oxfmt
  - '@oxfmt/*'
  - '@oxc-project/*'
  - vitest
  - '@vitest/*'
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
