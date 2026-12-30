# migration_yarn_path_without_launcher

## `vp migrate --no-interactive`


## `vpt rm ../home/.vite-plus/config.json`

the global install's config is the local CLI's only sign of a global install


## `vp migrate --no-interactive`

an up-to-date project needs no Yarn

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```

## `vpt json-edit package.json devDependencies.vite-plus 0.2.0`


## `vp migrate --no-interactive`

an upgrade needs the version of the `yarnPath` release

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
■ No usable yarn was found on PATH. Install it, or install the global `vp` CLI so Vite+ can manage it.
[Error: No usable yarn was found on PATH. Install it, or install the global `vp` CLI so Vite+ can manage it.] {
  code: 'GenericFailure'
}
```
