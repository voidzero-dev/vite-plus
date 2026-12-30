# migration_repeat_without_yarn

## `vpt write-file yarn.lock '__metadata:
  version: 8
'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
▲ ⚠ Vite+ does not currently support Yarn Plug'n'Play (PnP).
◆ ✔ Switched Yarn to node-modules mode
◇ Migrated . to Vite+ <version>
• Node <version>  yarn <version>
• 2 config updates applied
• Package manager settings configured
```

## `vpt rm ../home/.vite-plus/config.json`

the global install's config is the local CLI's only sign of a global install


## `vp migrate --no-interactive`

an up-to-date project needs no yarn

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```
