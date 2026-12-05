# command_self_setup_homebrew_cancel_mode

Cancelling the first management prompt must leave shell profiles and entrypoints untouched.

## `node cancel-mode.mjs prepare`


## `HOME=${workspace}/node VP_HOME=${workspace}/node/vp PATH=${workspace}/system-bin ./brew/bin/vp env off node`

**Exit code:** 1

**→ expect-milestone:** `confirm:self-setup:ready`

```
VITE+ - The Unified Toolchain for the Web

? Would you like Vite+ to manage your Node.js and package-manager versions? (y/n) › yes
```

**← write-key:** `ctrl-c`

```
VITE+ - The Unified Toolchain for the Web

? Would you like Vite+ to manage your Node.js and package-manager versions? (y/n) › yes
```

## `HOME=${workspace}/pnpm VP_HOME=${workspace}/pnpm/vp PATH=${workspace}/system-bin ./brew/bin/vp env on pnpm`

**Exit code:** 1

**→ expect-milestone:** `confirm:self-setup:ready`

```
VITE+ - The Unified Toolchain for the Web

? Would you like Vite+ to manage your Node.js and package-manager versions? (y/n) › yes
```

**← write-key:** `ctrl-c`

```
VITE+ - The Unified Toolchain for the Web

? Would you like Vite+ to manage your Node.js and package-manager versions? (y/n) › yes
```

## `node cancel-mode.mjs verify`

```
node: shell profiles unchanged, no vp link, config or shell scripts
pnpm: shell profiles unchanged, no vp link, config or shell scripts
```
