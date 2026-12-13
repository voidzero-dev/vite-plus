# declining_nvmrc_overwrite_keeps_the_existing_setup

## `vp env pin 22.13.0 --no-install`

**→ expect-milestone:** `confirm:env-pin:ready`

```
VITE+ - The Unified Toolchain for the Web

.nvmrc already exists with version 20.18.0
Overwrite with 22.13.0? (Y/n):
```

**← write-line:** `n`

```
VITE+ - The Unified Toolchain for the Web

.nvmrc already exists with version 20.18.0
Overwrite with 22.13.0? (Y/n): n
Cancelled.
```

## `vpt print-file .nvmrc package.json`

```
# Node for local tools and CI
<version> # keep this comment
{
  "name": "env-pin-nvmrc",
  "private": true
}
```
