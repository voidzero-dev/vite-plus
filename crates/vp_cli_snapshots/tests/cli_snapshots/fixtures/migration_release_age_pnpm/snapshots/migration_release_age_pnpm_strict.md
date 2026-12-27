# migration_release_age_pnpm_strict

pnpm 11 has a default release age, and rejects newer versions only in strict mode.

## `vpt json-edit package.json packageManager pnpm@11.6.0`


## `vpt write-file pnpm-workspace.yaml 'minimumReleaseAgeStrict: true
minimumReleaseAgeExclude:
  - '\''@acme/*'\''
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
minimumReleaseAgeStrict: true
minimumReleaseAgeExclude:
  - '@acme/*'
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
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: 'catalog:'
```
