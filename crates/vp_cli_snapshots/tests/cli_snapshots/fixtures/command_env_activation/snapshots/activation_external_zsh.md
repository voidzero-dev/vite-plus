# activation_external_zsh

## `node verify.mjs external zsh`

```
First setup:
$ vp env list node
Setup:
  Preparing vite-plus environment.

Created Shims:
  <workspace>/activation/user/.local/share/vite-plus/bin/node
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/npm
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/npx
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/pnpm
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/pnpx
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/pn
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/pnx
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/yarn
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/yarnpkg
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/bun
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/bunx
  <workspace>/activation/user/.local/share/vite-plus/bin/vpx
  <workspace>/activation/user/.local/share/vite-plus/bin/vpr

Next Steps:
  Activate Vite+ in this terminal:
  . "<workspace>/activation/user/.config/vite-plus/env"

  Add the command to your .zshrc file to activate future Zsh terminals.

  Restart an already-running IDE to load its environment. Run `vp env doctor` to verify.
✓ Vite+ setup complete.
VITE+ - The Unified Toolchain for the Web

Node.js
  * <version> current

note: Run `vp env clean` to free disk space from unused managed runtimes and package manager caches.
Setup with an existing profile entry:
$ vp env setup
VITE+ - The Unified Toolchain for the Web

Setup:
  Preparing vite-plus environment.

Skipped Shims:
  <workspace>/activation/user/.local/share/vite-plus/bin/node
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/npm
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/npx
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/pnpm
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/pnpx
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/pn
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/pnx
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/yarn
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/yarnpkg
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/bun
  <workspace>/activation/user/.local/share/vite-plus/fallback-bin/bunx
  <workspace>/activation/user/.local/share/vite-plus/bin/vpx
  <workspace>/activation/user/.local/share/vite-plus/bin/vpr

  Use --refresh to update existing shims.

Next Steps:
  Activate Vite+ in this terminal:
  . "<workspace>/activation/user/.config/vite-plus/env"

  Or open a new terminal to load your configured shell profile.

  Restart an already-running IDE to load its environment. Run `vp env doctor` to verify.
Same terminal:
$ command -v node
<workspace>/activation/system/node
$ node --version
system-node
$ . "<workspace>/activation/user/.config/vite-plus/env"
$ command -v node
<workspace>/activation/user/.local/share/vite-plus/bin/node
$ node --version
<version>
$ vp env list node
VITE+ - The Unified Toolchain for the Web

Node.js
  * <version> current

note: Run `vp env clean` to free disk space from unused managed runtimes and package manager caches.
```
