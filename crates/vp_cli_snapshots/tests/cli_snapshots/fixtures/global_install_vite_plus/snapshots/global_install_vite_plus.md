# global_install_vite_plus

The commands of `vite-plus` are the global CLI itself, so only `vp upgrade` can update it. Nothing is downloaded or recorded.

## `vp install -g vite-plus`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: Cannot install vite-plus globally with `vp install -g`.
Use `vp upgrade` to update the global CLI.
```

## `vp install -g vite-plus@latest`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: Cannot install vite-plus globally with `vp install -g`.
Use `vp upgrade` to update the global CLI.
```

## `vp add -g vp-test-echo vite-plus`

Other packages in the same command are not installed either

**Exit code:** 1

```
error: Cannot install vite-plus globally with `vp install -g`.
Use `vp upgrade` to update the global CLI.
```

## `vp update -g vite-plus`

**Exit code:** 1

```
error: Cannot update vite-plus globally with `vp update -g`.
Use `vp upgrade` to update the global CLI.
```

## `vp list -g`

```
No global packages installed.

Install packages with: vp install -g <package>
```
